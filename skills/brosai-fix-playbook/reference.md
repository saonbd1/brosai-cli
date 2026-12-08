# BrosAi fix playbook - problems and solution code

Every code block below is copied from the real source files: **Before** from the original (or your merged) version, **Fix** from the fixed tree.

- `bash check.sh` (from anywhere) shows which fixes are present.
- `bash run-tests.sh` proves they work (Node >= 22.18). Test files are in `tests/`; each takes `SRC=<repo>/src` and defaults to this repo.

---

## 1. Allowlist command injection

**Files:** `src/allow.ts`

**Problem.** An allowlist pattern such as `npm test*` also auto-approved `npm test; rm -rf ~`, `npm test && curl x | sh` or `npm test $(whoami)`.

**Why.** `*` was turned into `.*` and the result matched the whole command string. Only `isReadOnlyCommand` rejected shell metacharacters; `isAllowlisted` did not.

**Before (buggy):**

```ts
function patternToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}
```
```ts
export function isAllowlisted(cmd: string): boolean {
  return allowedCommands().some((p) => patternToRegex(p).test(cmd.trim()));
}
```

**Fix:**

```ts
/** Shell metacharacters that let one approved prefix smuggle in a second command. */
const SHELL_META = /[;&|`<>\n\r]|\$\(|\$\{/;

export function isAllowlisted(cmd: string): boolean {
  // An allowlist pattern like "npm test*" must never approve "npm test; rm -rf ~".
  if (SHELL_META.test(cmd)) return false;
  return allowedCommands().some((p) => patternToRegex(p).test(cmd.trim()));
}
```

**Verify:** `tests/bugfix.test.ts` (`allow: blocks injection ;`, `$()`, `&&`).

---

## 2. Allowlist `?` wildcard never worked

**Files:** `src/allow.ts`

**Problem.** `make ?` should match `make a` but matched only a literal dot.

**Why.** The escape step turned `?` into `\?` and the following `.replace(/\?/g, ".")` then rewrote the `?` inside `\?`, leaving `\.`. Order of operations: escape *everything first* (including `*` and `?`), then convert the escaped wildcards back.

**Before (buggy):**

```ts
function patternToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}
```

**Fix:**

```ts
function patternToRegex(pattern: string): RegExp {
  // escape every regex metachar (including * and ?), then turn the escaped wildcards back into regex
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\*?]/g, "\\$&")
    .replace(/\\\*/g, ".*")
    .replace(/\\\?/g, ".");
  return new RegExp(`^${escaped}$`);
}
```

**Verify:** `tests/bugfix.test.ts` (`allow: ? matches 1 char`, `? not literal-dot`).

---

## 3. `edit_file` corrupts text containing `$`, and fails on CRLF files

**Files:** `src/tools/index.ts`

**Problem.** Replacing with new code that contains `$&`, `$'`, `$1` (shell, regex, JS template strings) wrote garbage. Files with Windows line endings could not be edited because the model sends LF-only text.

**Why.** `String.prototype.replace(str, str)` interprets `$` patterns in the replacement. `split(old).length` also allocates a copy of the file per call.

**Before (buggy):**

```ts
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const p = safePath(ctx, args.path);
      if (!existsSync(p)) return { ok: false, output: `File not found: ${args.path}` };
      const content = readFileSync(p, "utf8");
      const count = content.split(args.old_string).length - 1;
      if (count === 0) return { ok: false, output: "old_string not found in file" };
      if (count > 1) return { ok: false, output: `old_string appears ${count} times; provide more context` };
      const tmp = `${p}.tmp-${process.pid}`;
      writeFileSync(tmp, content.replace(args.old_string, args.new_string), "utf8");
      renameSync(tmp, p);
      return { ok: true, output: `Edited ${relative(ctx.cwd, p)}` };
    },
```

**Fix:**

```ts
/** Locate old_string in content, trying progressively looser matches. Returns splice coords or a miss reason. */
function locateEdit(content: string, oldS: string): { start: number; len: number } | { ambiguous: number } | null {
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
```

`edit_file` tool:

```ts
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
```

Rule: never feed model/user text to `String.replace` as the replacement; locate with `indexOf`/regex, then `slice` (the splice line above).

**Verify:** `tests/bugfix.test.ts` (`edit_file literal $ preserved`), `tests/perf.test.ts` (`edit_file matches LF input against CRLF file`).

---

## 4. Ctrl+C mid-turn corrupts the saved conversation

**Files:** `src/agent.ts`

**Problem.** Cancelling while several tool calls were pending left some `tool_call`s without a `tool` message. The next `--continue`/resume failed at the provider with an API error.

**Why.** The loop `break`-ed right after the current tool, so the remaining calls never got a result. Providers require every `tool_call_id` to be answered.

**Before (buggy):**

```ts
    for (const tc of toolCalls) {
      opts.events?.onToolStart?.(tc.name, tc.arguments);
      const result = await runTool(tc.name, tc.arguments, ctx);
      opts.events?.onToolEnd?.(tc.name, result);
      messages.push({ role: "tool", tool_call_id: tc.id, name: tc.name, content: result.output });
      if (opts.signal?.aborted) { cancelled = true; break; }
    }
    if (cancelled) break;
```

**Fix:**

```ts
    let i = 0;
    while (i < toolCalls.length) {
      // Every tool_call must get a tool message, even after Ctrl+C, or the saved history is invalid.
      if (cancelled || opts.signal?.aborted) {
        cancelled = true;
        for (; i < toolCalls.length; i++) {
          const tc = toolCalls[i];
          pushNew({ role: "tool", tool_call_id: tc.id, name: tc.name, content: "Cancelled by user before this tool ran" });
        }
        break;
      }
      let j = i + 1;
      // Consecutive read-only calls run concurrently, capped at MAX_PARALLEL per
      // batch; state-changing calls break the batch and run strictly in order.
      if (parallelSafe(toolCalls[i])) while (j < toolCalls.length && j - i < MAX_PARALLEL && parallelSafe(toolCalls[j])) j++;
      const batch = toolCalls.slice(i, j);
      for (const tc of batch) opts.events?.onToolStart?.(tc.name, tc.arguments);
      const results = batch.length === 1
        ? [await runTool(batch[0].name, batch[0].arguments, ctx)]
        : await Promise.all(batch.map((tc) => runTool(tc.name, tc.arguments, ctx)));
      batch.forEach((tc, k) => {
        opts.events?.onToolEnd?.(tc.name, results[k]);
        pushNew({ role: "tool", tool_call_id: tc.id, name: tc.name, content: results[k].output });
      });
      i = j;
      if (opts.signal?.aborted) cancelled = true;
    }
    if (cancelled) break;
```

**Verify:** `tests/bugfix.test.ts` (`abort: all 3 tool_calls answered`).

---

## 5. Edits drop the executable bit

**Files:** `src/tools/index.ts`

**Problem.** `edit_file`/`write_file`/`apply_patch` on a script removed `+x`.

**Why.** Atomic write = write temp file + rename; the temp file got default permissions, not the original's.

**Before (buggy):**

```ts
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const p = safePath(ctx, args.path);
      mkdirSync(dirname(p), { recursive: true });
      const tmp = `${p}.tmp-${process.pid}`;
      writeFileSync(tmp, args.content, "utf8");
      renameSync(tmp, p);
      return { ok: true, output: `Wrote ${relative(ctx.cwd, p)} (${args.content.length} bytes)` };
    },
```

**Fix:**

```ts
/** Atomic write that keeps the existing file's permission bits (e.g. the +x on scripts). */
function writeAtomic(p: string, content: string): void {
  let mode = 0o666;
  try { mode = statSync(p).mode & 0o777; } catch {}
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { encoding: "utf8", mode });
  renameSync(tmp, p);
}
```

All three writers call `writeAtomic(p, content)`.

**Verify:** `tests/bugfix.test.ts` (`edit_file keeps +x`).

---

## 6. Workspace sandbox: symlink escape and `..foo` false positive

**Files:** `src/tools/index.ts`

**Problem.** A symlink inside the workspace pointing at `/etc` let file tools read outside it. Separately, a legitimate file named `..foo.txt` was rejected.

**Why.** The check was lexical (`rel.startsWith("..")`). It must (a) compare path *segments* and (b) compare `realpath`s, resolving the deepest existing ancestor for files that do not exist yet.

**Before (buggy):**

```ts
function safePath(ctx: ToolContext, p: string): string {
  const abs = isAbsolute(p) ? resolve(p) : resolve(ctx.cwd, p);
  const rel = relative(ctx.cwd, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`Path escapes workspace: ${p}`);
  return abs;
}
```

**Fix:**

```ts
function isInside(base: string, target: string): boolean {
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
  if (!isInside(ctx.cwd, abs)) throw new Error(`Path escapes workspace: ${p}`);
  if (!isInside(realish(ctx.cwd), realish(abs))) throw new Error(`Path escapes workspace via symlink: ${p}`);
  return abs;
}
```

**Verify:** `tests/bugfix.test.ts` (`symlink escape blocked`, `'..foo' filename allowed`). Note: `run_command` is NOT sandboxed by this.

---

## 7. "Read-only" auto-approve list was too generous

**Files:** `src/allow.ts`

**Problem.** `printenv`, `cat ~/.brosai/config.json`, `git branch -D x`, `sort -o file`, `git diff --output=file`, `rg --pre=sh` were auto-approved. The first two leak API keys to the model; the rest write files or run programs.

**Why.** First-token matching assumed every flag of an allowed binary is harmless.

**Fix:**

```ts
/** True when the command is a simple read-only invocation with no shell metacharacters. */
export function isReadOnlyCommand(cmd: string): boolean {
  const c = cmd.trim();
  if (!c) return false;
  // reject compound/expansive commands — first-token matching is meaningless otherwise
  if (/[;&|`$<>\\\n]/.test(c) || c.includes("$(")) return false;
  const tokens = c.split(/\s+/);
  const bin = tokens[0].replace(/^.*\//, "");
  if ((bin === "rg" || bin === "grep") && tokens.some((t) => t.startsWith("--pre"))) return false;
  // reading the agent's own config would leak provider API keys to the model
  if (/\.brosai|config\.json|\.env|\.ssh|\.aws|id_rsa/i.test(c)) return false;
  if (SAFE_BINARIES.has(bin)) return true;
  if (bin === "git") {
    const args = tokens.slice(1).filter((t) => !t.startsWith("-"));
    // git global flags like -c key=val or --exec-path can execute arbitrary commands
    if (tokens.slice(1).some((t) => t === "-c" || t.startsWith("--exec") || t === "-C" || t.startsWith("--git-dir") || t.startsWith("--work-tree"))) return false;
    if (tokens.some((t) => t === "--output" || t.startsWith("--output="))) return false;
    return SAFE_GIT_SUBCOMMANDS.has(args[0] ?? "");
  }
  return false;
}
```

Also removed from `SAFE_BINARIES`/`SAFE_GIT_SUBCOMMANDS`: `printenv`, `less`, `more`, `sort`, and `git branch`.

**Verify:** `tests/bugfix.test.ts` (`readonly: printenv no`, `cat config no`, `git branch -D no`, `rg --pre no`).

---

## 8. `install.sh` installed a Linux binary on macOS

**Files:** `install.sh`

**Problem.** On macOS the script downloaded `brosai-linux`, which cannot run.

**Why.** Only a Linux (and Windows) binary is released, but the OS `case` accepted `darwin`.

**Before (buggy):**

```bash
  linux|darwin) ;;
```

**Fix:**

```bash
case "$OS" in
  linux) ;;
  darwin)
    echo "No prebuilt macOS binary is published yet (the release only has a Linux build)." >&2
    echo "Build from source instead: bun build src/cli.ts --compile --outfile brosai" >&2
    exit 1 ;;
  *) echo "Unsupported OS: $OS" >&2; exit 1 ;;
esac
```

**Verify:** `bash -n install.sh`, then run it on a Mac: it must exit 1 with the build-from-source hint. Real fix: publish a macOS asset in `release.sh`.

---

## 9. `glob`/`grep` file discovery: slow, wrong, and blind to dotfolders

**Files:** `src/tools/fast.ts`, `src/tools/index.ts`

**Problem.** `glob "*.ts"` matched nothing (only root files); `.github/**` was invisible; `node_modules` and ignored files were walked on every call; one `statSync` per entry.

**Why.** A hand-written recursive walk with a `startsWith(".")` skip, `statSync` per file, and the glob tested against the full relative path. Use `git ls-files` (accurate `.gitignore`, one process) and fall back to a `readdir`-with-types walk outside git. A glob without `/` matches the basename at any depth (gitignore/ripgrep semantics).

**Before (buggy):**

```ts
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const results: string[] = [];
      const regex = globToRegex(args.pattern);
      const skip = new Set(["node_modules", ".git", "dist", ".next", "target", ".venv", "__pycache__"]);
      const walk = (dir: string, depth: number) => {
        if (depth > 12 || results.length > 500) return;
        let entries: string[];
        try { entries = readdirSync(dir); } catch { return; }
        for (const name of entries) {
          if (skip.has(name) || name.startsWith(".")) continue;
          const full = join(dir, name);
          try {
            if (statSync(full).isDirectory()) walk(full, depth + 1);
            else if (regex.test(relative(ctx.cwd, full))) results.push(relative(ctx.cwd, full));
          } catch {}
          if (results.length > 500) return;
        }
      };
      walk(ctx.cwd, 0);
      return { ok: true, output: results.length ? results.join("\n") : "No matches" };
    },
```

**Fix:**

```ts
function gitFiles(base: string): Promise<string[] | null> {
  return new Promise((res) => {
    execFile(
      "git",
      ["-C", base, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { maxBuffer: 128 * 1024 * 1024, timeout: 15_000, windowsHide: true },
      (err, out) => res(err ? null : String(out).split("\0").filter(Boolean)),
    );
  });
}
```
```ts
async function walkFiles(base: string, maxFiles: number): Promise<string[]> {
  const out: string[] = [];
  const stack: string[] = [base];
  let n = 0;
  while (stack.length && out.length < maxFiles) {
    const dir = stack.pop()!;
    let ents: Dirent[];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) stack.push(join(dir, e.name)); }
      else if (e.isFile()) out.push(posix(relative(base, join(dir, e.name))));
      if (++n % 4000 === 0) await tick(); // keep Ctrl+C / timers responsive on huge trees
    }
  }
  return out;
}
```
```ts
/** Files under `base`, as paths relative to `cwd` (posix separators), sorted. Includes dotfiles. */
export async function listWorkspaceFiles(cwd: string, base: string, maxFiles = 300_000): Promise<string[]> {
  const key = `${cwd}${base}${maxFiles}`;
  const hit = fileListCache.get(key);
  if (hit && Date.now() - hit.ts < FILE_LIST_TTL_MS) return hit.files;
  const rel = (await gitFiles(base)) ?? (await walkFiles(base, maxFiles));
  const prefix = posix(relative(cwd, base));
  const out = prefix ? rel.map((f) => `${prefix}/${f}`) : rel;
  out.sort();
  if (fileListCache.size >= 32) fileListCache.delete(fileListCache.keys().next().value!);
  fileListCache.set(key, { ts: Date.now(), files: out });
  return out;
}
```
```ts
/** gitignore-style glob rule: a pattern without "/" matches the basename anywhere. */
export function globMatcher(globToRegex: (g: string) => RegExp, pattern: string): (relPath: string) => boolean {
  const re = globToRegex(pattern);
  if (pattern.includes("/")) return (p) => re.test(p);
  return (p) => re.test(p.slice(p.lastIndexOf("/") + 1));
}
```

`glob` tool:

```ts
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const files = await listWorkspaceFiles(ctx.cwd, ctx.cwd);
      const match = globMatcher(globToRegex, String(args.pattern));
      const hits: string[] = [];
      let total = 0;
      for (const f of files) if (match(f)) { total++; if (hits.length < 500) hits.push(f); }
      if (!total) return { ok: true, output: "No matches" };
      return { ok: true, output: hits.join("\n") + (total > hits.length ? `\n…[${total - hits.length} more matches; narrow the pattern]` : "") };
    },
```

**Verify:** `tests/perf.test.ts` (`glob '*.ts' matches basenames`, `finds dotfolders`, `respects .gitignore`, non-git walk).

---

## 10. `grep` engine: ripgrep when present, safe async fallback otherwise

**Files:** `src/tools/fast.ts`, `src/tools/index.ts`

**Problem.** `grep` read every file fully, split into lines, tested the regex per line, searched binaries, blocked the event loop, and was ~8x slower than needed on a repo with a large `node_modules`.

**Why.** Synchronous full-tree walk + per-line regex. Fix: use `rg` if installed (pattern after `-e`, path after `--`, so a pattern like `--pre=sh` can never be parsed as a flag); otherwise JS with a whole-file multiline prefilter, binary skip (NUL in first 8 KB), size cap, and periodic yields. `rg` exit code 2 (regex syntax it rejects, e.g. lookahead) falls back to JS.

**Before (buggy):**

```ts
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      let re: RegExp;
      try { re = new RegExp(args.pattern); } catch (e) { return { ok: false, output: `Bad regex: ${e}` }; }
      const base = args.path ? safePath(ctx, args.path) : ctx.cwd;
      const globRe = args.glob ? globToRegex(args.glob) : null;
      const skip = new Set(["node_modules", ".git", "dist", ".next", "target"]);
      const hits: string[] = [];
      const walk = (dir: string, depth: number) => {
        if (depth > 12 || hits.length > 300) return;
        let entries: string[];
        try { entries = readdirSync(dir); } catch { return; }
        for (const name of entries) {
          if (skip.has(name)) continue;
          const full = join(dir, name);
          let st;
          try { st = statSync(full); } catch { continue; }
          if (st.isDirectory()) { walk(full, depth + 1); continue; }
          if (globRe && !globRe.test(relative(ctx.cwd, full))) continue;
          if (st.size > 2_000_000) continue;
          let text: string;
          try { text = readFileSync(full, "utf8"); } catch { continue; }
          const lines = text.split("\n");
          for (let i = 0; i < lines.length && hits.length < 300; i++) {
            if (re.test(lines[i])) hits.push(`${relative(ctx.cwd, full)}:${i + 1}: ${lines[i].slice(0, 300)}`);
          }
          if (hits.length > 300) return;
        }
      };
      walk(base, 0);
      return { ok: true, output: clip(hits.length ? hits.join("\n") : "No matches") };
    },
```

**Fix:**

```ts
export function hasRipgrep(): boolean {
  if (process.env.BROSAI_NO_RG === "1") return false;
  if (rgOk === null) {
    try { execFileSync("rg", ["--version"], { stdio: "ignore", timeout: 3000 }); rgOk = true; } catch { rgOk = false; }
  }
  return rgOk;
}
```
```ts
function runRg(o: GrepOptions): Promise<{ code: number; stdout: string; stderr: string }> {
  const args = ["--no-heading", "--line-number", "--color", "never", "--hidden", "--no-require-git", "--max-columns", "300", "--max-columns-preview", "-m", "200"];
  for (const d of [".git", ...SKIP_DIRS]) args.push("-g", `!${d}`);
  if (o.glob) args.push("-g", o.glob);
  if (o.ignoreCase) args.push("-i");
  if (o.filesOnly) args.push("--files-with-matches");
  else if (o.context > 0) args.push("-C", String(Math.min(o.context, 10)));
  args.push("-e", o.pattern, "--", o.target);
  return new Promise((resolve) => {
    const child = spawn("rg", args, { cwd: o.cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "", killed = false;
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => { out += d; if (out.length > 600_000 && !killed) { killed = true; child.kill(); } });
    child.stderr.on("data", (d: string) => { err += d; });
    const to = setTimeout(() => child.kill(), 30_000);
    const ab = () => child.kill();
    o.signal?.addEventListener("abort", ab, { once: true });
    child.on("error", () => { clearTimeout(to); resolve({ code: 2, stdout: out, stderr: "spawn failed" }); });
    child.on("close", (code) => { clearTimeout(to); o.signal?.removeEventListener("abort", ab); resolve({ code: killed ? 0 : (code ?? 2), stdout: out, stderr: err }); });
  });
}
```
```ts
async function jsGrep(o: GrepOptions, files: string[]): Promise<string[]> {
  let re: RegExp, pre: RegExp;
  const flags = o.ignoreCase ? "i" : "";
  re = new RegExp(o.pattern, flags);
  pre = new RegExp(o.pattern, flags + "m"); // whole-file prefilter: rejects non-matching files with one regex call
  const out: string[] = [];
  const ctx = Math.min(o.context, 10);
  let n = 0;
  for (const rel of files) {
    if (out.length >= o.maxResults || o.signal?.aborted) break;
    if (++n % 150 === 0) await tick();
    const abs = join(o.cwd, rel);
    let text: string;
    try {
      const st = statSync(abs);
      if (st.size > 1_500_000 || st.size === 0) continue;
      const buf = readFileSync(abs);
      if (buf.subarray(0, 8000).includes(0)) continue; // binary
      text = buf.toString("utf8");
    } catch { continue; }
    if (!pre.test(text)) continue;
    const lines = text.split("\n");
    const hits: number[] = [];
    for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) { hits.push(i); if (o.filesOnly) break; if (hits.length >= 200) break; }
    if (!hits.length) continue;
    if (o.filesOnly) { out.push(rel); continue; }
    const hitSet = new Set(hits);
    let next = 0, first = true;
    for (const h of hits) {
      const from = Math.max(0, h - ctx), to = Math.min(lines.length - 1, h + ctx);
      if (to < next) continue;
      const start = Math.max(from, next);
      if (ctx && !first && start > next) out.push("--");
      for (let i = start; i <= to; i++) {
        const sepc = hitSet.has(i) ? ":" : "-";
        out.push(`${rel}${sepc}${i + 1}${sepc}${lines[i].slice(0, 300)}`);
      }
      next = to + 1; first = false;
    }
  }
  return out;
}
```
```ts
export async function grepWorkspace(o: GrepOptions, globToRegex: (g: string) => RegExp, abs: string): Promise<string> {
  const cap = (lines: string[]) => {
    const shown = lines.slice(0, o.maxResults);
    return shown.join("\n") + (lines.length > o.maxResults ? `\n…[more results omitted; narrow the pattern, path or glob]` : "");
  };
  if (hasRipgrep()) {
    const r = await runRg(o);
    if (r.code === 0 || r.code === 1) {
      const lines = r.stdout.split("\n").filter((l, i, a) => l !== "" || i < a.length - 1);
      return lines.length && lines[0] !== "" ? cap(lines) : "No matches";
    }
    // exit 2 = e.g. regex syntax rg doesn't support (lookahead, backrefs): fall through to the JS engine
  }
  const files = await listWorkspaceFiles(o.cwd, abs);
  const match = o.glob ? globMatcher(globToRegex, o.glob) : null;
  const lines = await jsGrep(o, match ? files.filter(match) : files);
  return lines.length ? cap(lines) : "No matches";
}
```

`grep` tool (arguments `ignore_case`, `context`, `files_only` added):

```ts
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
      return { ok: true, output: clip(out) };
    },
```

**Verify:** `tests/perf.test.ts` (context lines, anchors, lookahead fallback, glob filter, path scope) and `tests/perf-rg.test.ts` (fake `rg`: argument order, exit 1/2 handling).

---

## 11. `read_file` loaded whole files and dumped binaries

**Files:** `src/tools/fast.ts`, `src/tools/index.ts`

**Problem.** A 49 MB log was read fully just to show 20 lines; a binary file produced 30k characters of garbage; huge single lines were returned verbatim.

**Why.** `readFileSync` + `split("\n")` on every call. Fix: read 64 KB chunks, split on byte `0x0A` (never inside a UTF-8 sequence), stop at the requested range, reject files with a NUL in the first 8 KB, cap line length, and tell the model how to continue (`offset=N`).

**Before (buggy):**

```ts
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const p = safePath(ctx, args.path);
      if (!existsSync(p)) return { ok: false, output: `File not found: ${args.path}` };
      return { ok: true, output: clip(lineSlice(readFileSync(p, "utf8"), args.offset, args.limit)) };
    },
```

**Fix:**

```ts
export function readLineRange(path: string, offset: number, limit: number, maxChars = 30_000, maxLineChars = 2000): LineRange {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.allocUnsafe(65536);
    const start = Math.max(1, offset);
    const end = start + Math.max(1, limit);
    const lines: string[] = [];
    let lineNo = 1, chars = 0, carry: Buffer = Buffer.alloc(0), more = false, firstChunk = true, stop = false;

    const take = (b: Buffer, from: number, to: number): boolean => {
      if (lineNo >= start && lineNo < end) {
        let s = b.toString("utf8", from, to);
        if (s.length > maxLineChars) s = s.slice(0, maxLineChars) + "…[line truncated]";
        if (chars + s.length > maxChars && lines.length) { more = true; return false; }
        lines.push(s); chars += s.length + 8;
      }
      lineNo++;
      return lineNo < end;
    };

    for (; !stop;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      if (firstChunk) {
        firstChunk = false;
        if (buf.subarray(0, Math.min(n, 8000)).includes(0)) throw new BinaryFileError(`binary file (${size} bytes)`);
      }
      const chunk = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      let from = 0, nl: number;
      while ((nl = chunk.indexOf(10, from)) >= 0) {
        const cont = take(chunk, from, nl);
        from = nl + 1;
        if (!cont) { stop = true; if (!more) more = from < chunk.length || readSync(fd, buf, 0, 1, null) > 0; break; }
      }
      carry = from < chunk.length ? Buffer.from(chunk.subarray(from)) : Buffer.alloc(0);
    }
    if (!stop && carry.length) take(carry, 0, carry.length); // final line without trailing newline
    return { lines, first: start, more, size };
  } finally {
    closeSync(fd);
  }
}
```

`read_file` tool:

```ts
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
```

**Verify:** `tests/perf.test.ts` (paging, EOF, no trailing newline, empty, binary, multibyte across a chunk boundary).

---

## 12. `run_command`: hangs, orphaned processes, lost output

**Files:** `src/tools/fast.ts`, `src/tools/index.ts`

**Problem.** `cat` (open stdin) and `sleep 30 &` hung until the timeout; a timeout killed only the shell, not its children; Ctrl+C did not stop a running command; >4 MB output hit `maxBuffer` and lost data; a login shell was spawned for every command.

**Why.** `execFile("bash", ["-lc", cmd], { timeout, maxBuffer })`. Fix: `spawn` with `stdio: ["ignore", ...]`, its own process group (`detached`) so the whole tree can be killed (`kill(-pid)`), an `AbortSignal` from the agent, bounded head+tail capture, finish shortly after `exit` even if a background child keeps the pipes open, and the login-shell `PATH` resolved once per session (`BROSAI_LOGIN_SHELL=1` restores per-command login shells).

**Before (buggy):**

```ts
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      if (ctx.approve && !(await ctx.approve(args.command))) return { ok: false, output: "Command denied by user" };
      const timeout = Math.min(args.timeout_ms ?? 120_000, 600_000);
      const isWin = process.platform === "win32";
      const shell = isWin ? "cmd.exe" : "/bin/bash";
      const shellArgs = isWin ? ["/d", "/s", "/c", args.command] : ["-lc", args.command];
      return await new Promise((resolvePromise) => {
        execFile(shell, shellArgs, { cwd: ctx.cwd, timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
          const code = err && typeof (err as any).code === "number" ? (err as any).code : err ? 1 : 0;
          resolvePromise({ ok: code === 0, output: clip(`$ ${args.command}\n${stdout ?? ""}${stderr ? "\n[stderr]\n" + stderr : ""}\n[exit ${code}]`) });
        });
      });
    },
```

**Fix:**

```ts
/** Resolve the user's login-shell PATH once (so nvm/pyenv/brew tools still work) instead of paying a login shell per command. */
function getLoginPath(): Promise<string | null> {
  if (process.platform === "win32" || process.env.BROSAI_LOGIN_SHELL === "1") return Promise.resolve(null);
  loginPath ??= new Promise((res) => {
    execFile("/bin/bash", ["-lc", "printf '\\n__BROSAI_PATH__%s__END__' \"$PATH\""], { timeout: 6000, windowsHide: true }, (err, out) => {
      const m = /__BROSAI_PATH__([\s\S]*?)__END__/.exec(String(out));
      res(err || !m ? null : m[1].trim() || null);
    });
  });
  return loginPath;
}
```
```ts
class Capture {
  head = ""; tail = ""; dropped = 0; total = 0;
  headMax: number; tailMax: number;
  constructor(headMax: number, tailMax: number) { this.headMax = headMax; this.tailMax = tailMax; }
  push(s: string) {
    this.total += s.length;
    if (this.head.length < this.headMax) { const room = this.headMax - this.head.length; this.head += s.slice(0, room); s = s.slice(room); }
    if (s) {
      this.tail += s;
      if (this.tail.length > this.tailMax * 2) { const cut = this.tail.length - this.tailMax; this.dropped += cut; this.tail = this.tail.slice(cut); }
    }
  }
  text(): string {
    let tail = this.tail, dropped = this.dropped;
    if (tail.length > this.tailMax) { dropped += tail.length - this.tailMax; tail = tail.slice(-this.tailMax); }
    return dropped ? `${this.head}\n…[${dropped} chars omitted]…\n${tail}` : this.head + tail;
  }
}
```
```ts
export function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") { execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], () => {}); return; }
  try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
  const pid = child.pid;
  setTimeout(() => { try { process.kill(-pid, "SIGKILL"); } catch {} }, 2000).unref();
}
```
```ts
export async function runShell(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<ShellResult> {
  const isWin = process.platform === "win32";
  const lp = await getLoginPath();
  const env = { ...process.env };
  if (lp) {
    const have = new Set((process.env.PATH ?? "").split(":"));
    env.PATH = [...lp.split(":"), ...[...have]].filter((p, i, a) => p && a.indexOf(p) === i).join(":");
  }
  const useLogin = process.env.BROSAI_LOGIN_SHELL === "1";
  const shell = isWin ? "cmd.exe" : "/bin/bash";
  const args = isWin ? ["/d", "/s", "/c", command] : [useLogin ? "-lc" : "-c", command];

  return await new Promise<ShellResult>((resolve) => {
    const child = spawn(shell, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: !isWin, windowsHide: true });
    const out = new Capture(14_000, 14_000), err = new Capture(4_000, 6_000);
    let timedOut = false, cancelled = false, done = false;
    child.stdout!.setEncoding("utf8"); child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (d: string) => out.push(d));
    child.stderr!.on("data", (d: string) => err.push(d));

    const finish = (code: number) => {
      if (done) return; done = true;
      clearTimeout(timer); signal?.removeEventListener("abort", onAbort);
      child.stdout!.destroy(); child.stderr!.destroy(); // a leftover background process must not hold us hostage
      resolve({ code, stdout: out.text(), stderr: err.text(), timedOut, cancelled });
    };
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const onAbort = () => { cancelled = true; killTree(child); };
    if (signal?.aborted) onAbort(); else signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (e) => { err.push(String(e.message)); finish(127); });
    // 'exit' fires when the shell ends; give the pipes a moment to drain, then stop waiting (background children keep them open)
    child.on("exit", (code, sig) => { const c = code ?? (sig ? 128 : 1); setTimeout(() => finish(c), 150).unref(); });
    child.on("close", (code, sig) => finish(code ?? (sig ? 128 : 1)));
  });
}
```

`run_command` tool (needs `ctx.signal`, set in `agent.ts`: `ctx = { ..., signal: opts.signal }`):

```ts
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      if (ctx.approve && !(await ctx.approve(args.command))) return { ok: false, output: "Command denied by user" };
      const timeout = Math.min(Math.max(Number(args.timeout_ms) || 120_000, 1000), 600_000);
      const r = await runShell(String(args.command), ctx.cwd, timeout, ctx.signal);
      invalidateFileListCache(); // commands can create/delete/rename files
      const notes = [r.timedOut ? `[timed out after ${Math.round(timeout / 1000)}s and killed]` : "", r.cancelled ? "[cancelled]" : ""].filter(Boolean).join("\n");
      const hint = r.code !== 0 && !r.timedOut && !r.cancelled ? commandHint(r) : "";
      return {
        ok: r.code === 0 && !r.timedOut && !r.cancelled,
        output: `$ ${args.command}\n${r.stdout}${r.stderr ? "\n[stderr]\n" + r.stderr : ""}${hint ? "\n" + hint : ""}\n${notes ? notes + "\n" : ""}[exit ${r.code}]`,
      };
    },
```

**Verify:** `tests/perf.test.ts` (stdin closed, background child, 20 MB output bounded, exit codes, timeout kills the tree, Ctrl+C aborts).

---

## 13. `web_fetch` stalled on huge pages

**Files:** `src/tools/fast.ts`, `src/tools/index.ts`

**Problem.** A 60 MB page hit the 20 s timeout and returned an error; memory use was unbounded.

**Why.** `await res.text()` reads the whole body. Stream it and stop at a byte cap.

**Before (buggy):**

```ts
        let text = await res.text();
```

**Fix:**

```ts
export async function readBodyCapped(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: await res.text(), truncated: false };
  const reader = res.body.getReader();
  const parts: Buffer[] = [];
  let total = 0, truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(Buffer.from(value));
    total += value.byteLength;
    if (total >= maxBytes) { truncated = true; await reader.cancel().catch(() => {}); break; }
  }
  return { text: Buffer.concat(parts).subarray(0, maxBytes).toString("utf8"), truncated };
}
```

In the tool:

```ts
    const body = await readBodyCapped(res, 2_000_000);
          const body = await readBodyCapped(res, 2_000_000);
```

**Verify:** A `web_fetch` of a 60 MB stream now returns in about 2 s (see the benchmark script `brosai-bench.ts` if you kept it).

---

## 14. Read-only tool calls ran one at a time

**Files:** `src/agent.ts`

**Problem.** When the model asked for 4 `web_fetch`/`read_file`/`grep` calls in one turn, they ran sequentially (4 x 300 ms = 1.2 s instead of 0.3 s).

**Why.** A plain `for` loop. Fix: group consecutive calls that cannot change state (and never prompt) and run each group with `Promise.all`; mutating calls keep strict order; results are appended in the model's original order.

**Fix:**

```ts
const PARALLEL_SAFE = new Set(["read_file", "glob", "grep", "list_dir", "web_fetch", "load_skill", "web_search"]);
const MAX_PARALLEL = 5;

/** True when a call cannot change workspace state and never prompts, so it may run alongside its neighbours. */
function parallelSafe(tc: { name: string; arguments: string }): boolean {
  if (PARALLEL_SAFE.has(tc.name)) return true;
  if (tc.name === "spawn_agent") { try { return JSON.parse(tc.arguments || "{}").read_only === true; } catch { return false; } }
  return false;
}
```

The batch loop (capped at `MAX_PARALLEL`) is shown in section 4 (the same loop also handles cancellation).

**Verify:** `tests/perf.test.ts` (`fetch,fetch | write | fetch,fetch -> two concurrent batches`, order preserved).

---

## 15. Merge mishap: patched tools file in the wrong folder

**Files:** `src/tools/index.ts` vs `src/index.ts`

**Problem.** After applying patches the tree had the *old* `src/tools/index.ts` and a stray copy of the new one at `src/index.ts` (which imports `./fast.ts` and therefore cannot load). Every tool fix was silently inactive: 4 bug-fix checks and 16 performance checks failed.

**Why.** File copied to the wrong directory. Nothing imports `src/index.ts`, so nothing failed loudly.

**Fix:**

```bash
# detect
test -e src/index.ts && echo 'STRAY src/index.ts'
grep -n 'fast.ts' src/tools/index.ts || echo 'tools/index.ts does not use fast.ts'
# repair (only if the stray file is the newer, patched one)
mv src/index.ts src/tools/index.ts
bash skills/brosai-fix-playbook/check.sh
```

**Verify:** `bash skills/brosai-fix-playbook/check.sh` (reports every missing fix), then `run-tests.sh`.

---

## 16. `brosai update` overwrote the source file

**Files:** `src/update.ts`

**Problem.** Running `brosai update` from source (`node src/cli.ts update`) replaced `cli.ts` with a downloaded Linux binary. On macOS it would also fetch the Linux asset.

**Why.** The target was `process.argv[1]`, which is the *script* under node/bun, not the executable.

**Before (buggy):**

```ts
  const { resolve } = await import("node:path");
  const target = resolve(process.argv[1] ?? "brosai");
  if (process.platform === "win32") {
    // Can't overwrite a running exe; write sibling and tell user to swap.
    const tmp = target + ".new";
    writeFileSync(tmp, buf);
    return `downloaded v${tag} to ${tmp} — close brosai and rename it to brosai.exe`;
  }
  const tmp = target + ".new";
  writeFileSync(tmp, buf, { mode: 0o755 });
  chmodSync(tmp, 0o755);
  try { renameSync(tmp, target); }
  catch {
    writeFileSync(target, buf, { mode: 0o755 });
  }
  return `updated to v${tag}`;
```

**Fix:**

```ts
/** The file `brosai update` may replace: only a compiled brosai binary — never node/bun running source. */
export function updateTarget(execPath: string = process.execPath): string | null {
  const base = execPath.split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, "");
  if (base === "node" || base === "bun" || base === "nodejs") return null;
  return execPath;
}
```

Used at the top of `selfUpdate()`:

```ts
  if (!updateTarget()) return "running from source — update with: git pull (or reinstall the release binary)";
  if (process.platform === "darwin") return "no prebuilt macOS binary is published; update from source with: git pull";
```

**Verify:** `tests/fixes.test.ts` (`update from source: refuses and leaves cli.ts intact`, `update as compiled binary: replaces it atomically`).

---

## 17. Web approvals: every command prompted, and IDs were reused

**Files:** `src/web.ts`, `src/cli.ts`

**Problem.** In `brosai web` even `ls` and `git status` needed a click, and `--yes`/allowlist were ignored. Approval ids restarted at 1 whenever the queue emptied, so a late click on an old card could approve a *different*, newer command.

**Why.** `makeWebApprover` queued everything and derived ids from `Math.max(queue)+1`.

**Before (buggy):**

```ts
/** Approver that queues requests for the web UI instead of prompting on a TTY. */
export function makeWebApprover(approvals: WebApproval[], state: { all: boolean }) {
  return (cmd: string) =>
    new Promise<{ ok: boolean; all?: boolean }>((resolve) => {
      if (state.all) return resolve({ ok: true, all: true });
      const id = approvals.length ? Math.max(...approvals.map((a) => a.id)) + 1 : 1;
      approvals.push({
        id,
        cmd,
        resolve: (ok, all) => {
          if (all) state.all = true;
          resolve({ ok, all });
        },
      });
    }).then((r) => r.ok);
}
```

**Fix:**

```ts
/** Approver that queues requests for the web UI instead of prompting on a TTY. */
export function makeWebApprover(approvals: WebApproval[], state: { all: boolean }, autoApprove?: (cmd: string) => boolean, onPending?: () => void) {
  let nextId = 1; // monotonic: a stale click on an old id can never approve a newer command
  return (cmd: string) =>
    new Promise<{ ok: boolean; all?: boolean }>((resolve) => {
      if (state.all || autoApprove?.(cmd)) return resolve({ ok: true, all: !!state.all });
      const id = nextId++;
      approvals.push({
        id,
        cmd,
        resolve: (ok, all) => {
          if (all) state.all = true;
          resolve({ ok, all });
        },
      });
      onPending?.();
    }).then((r) => r.ok);
}
```

Wiring in `cli.ts`:

```ts
    opts.approveFn = makeWebApprover(approvals, webApproveState, (cmd) => opts.yes || isReadOnlyCommand(cmd) || isAllowlisted(cmd), () => approvalNotify?.());
```

**Verify:** `tests/fixes.test.ts` (`web approver auto-approves read-only commands`, `ids are monotonic`).

---

## 18. Web: concurrent turns and a hang after cancelling an approval

**Files:** `src/web.ts`

**Problem.** Two simultaneous messages ran two turns on the same session and interleaved the history. Closing the browser tab (or Stop) while a command awaited approval left the agent waiting forever, and the approval card stayed in the queue.

**Why.** No single-turn guard, and the pending approval promise was never settled on abort.

**Fix:**

```ts
  // One agent turn at a time: concurrent turns would interleave writes to the shared session history.
  let busy = false;
  // SSE subscribers for live approval-list updates (replaces client-side polling).
  const approvalSubs = new Set<import("node:http").ServerResponse>();
  const approvalList = () => approvals.map((a) => ({ id: a.id, cmd: a.cmd }));
  const emitApprovals = () => {
    if (!approvalSubs.size) return;
    const data = `event: approvals\ndata: ${JSON.stringify(approvalList())}\n\n`;
    for (const s of approvalSubs) { try { s.write(data); } catch { approvalSubs.delete(s); } }
  };
  const dropApproval = (a: WebApproval) => {
    const i = approvals.indexOf(a);
    if (i >= 0) approvals.splice(i, 1);
    emitApprovals();
  };
  const denyAllApprovals = () => { for (const a of approvals.splice(0)) { emitApprovals(); a.resolve(false); } };
```

Message endpoint:

```ts
        if (busy) {
          if (!stream) return json(409, { reply: "", error: "Agent is busy with another request" });
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
          res.write(`event: error\ndata: ${JSON.stringify({ error: "Agent is busy with another request" })}\n\n`);
          res.end();
          return;
        }
        if (stream) {
          const ac = new AbortController();
          // A cancelled/closed stream must also release any approval the agent is waiting on, or the turn hangs forever.
          ac.signal.addEventListener("abort", denyAllApprovals, { once: true });
          res.on("close", () => { if (!res.writableFinished) ac.abort(); });
```

`busy = true` is set before `await opts.onMessage(...)` and `busy = false` in `finally` (stream and plain paths). `/api/undo` and `/api/session` return 409 while busy.

**Verify:** `tests/fixes.test.ts` (busy rejection in SSE and plain mode, 409 on session reset, cancel denies the pending approval and the server recovers).

---

## 19. `brosai doctor` always took 2.5 s and could drop the update result

**Files:** `src/doctor.ts`

**Problem.** A fixed `await sleep(2500)` ran every time; if the update check took longer, its line was pushed after the report had printed. Measured 2.74 s; now 0.26 s.

**Why.** Fire-and-forget promise plus an unconditional sleep. A first attempt (`Promise.race` with `setTimeout`) *still* took 2.7 s because the un-cleared timer kept the process alive: always `clearTimeout` the losing timer.

**Before (buggy):**

```ts
  void pendingUpdate().then((u) => {
    if (u) warn("update", `v${u} available — run 'brosai update'`);
    else ok("update", "up to date");
  });
```
```ts
  // let the async update check land
  await new Promise((r) => setTimeout(r, 2500));
```

**Fix:**

```ts
let updateCheck: Promise<void> = Promise.resolve();
  updateCheck = pendingUpdate().then((u) => {
```
```ts
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([updateCheck, new Promise((r) => { waitTimer = setTimeout(r, 2500); })]);
  clearTimeout(waitTimer);
```

**Verify:** `time node src/cli.ts doctor` with a cached update check: well under 0.5 s.

---

## 20. Compaction threshold hard-coded to 32k

**Files:** `src/cli.ts`

**Problem.** On 200k-token models the agent compacted (summarised and dropped history) far too early.

**Why.** `contextWindow` defaulted to 32768 for every model. It is now guessed per model family; `--context-window` and `BROSAI_CONTEXT_WINDOW` still win.

**Before (buggy):**

```ts
  const opts: CliOpts = { cwd: process.cwd(), yes: false, json: false, maxSteps: 100, noCheckpoint: false, mode: "act", contextWindow: Number(process.env.BROSAI_CONTEXT_WINDOW) || 32768, raw: false };
```

**Fix:**

```ts
/** Compaction threshold input. Conservative defaults per model family; override with --context-window / BROSAI_CONTEXT_WINDOW. */
function guessContextWindow(providerId: string, model: string): number {
  const m = model.toLowerCase();
  if (/claude/.test(m) || providerId === "anthropic") return 200_000;
  if (/gpt-oss/.test(m)) return 131_072;
  if (/gpt-4o|gpt-4\.1|gpt-5|\bo[134]\b|gemini/.test(m)) return 128_000;
  if (/qwen/.test(m)) return 65_536;
  if (/deepseek/.test(m)) return 64_000;
  if (/nemotron|gemma/.test(m)) return 262_144;
  return 32_768;
}
```

```ts

```

**Verify:** `tests/fixes.test.ts` (`context window: claude 200k, gpt-5 128k, deepseek 64k, local 32k`).

---

## 21. Telegram bot answered "busy" to a fast follow-up

**Files:** `src/telegram.ts`

**Problem.** Right after the bot's final reply, a quick next message could be rejected with "A task is running" even though the task had finished.

**Why.** `running = null` was cleared in `finally`, i.e. *after* the reply had been sent. Go idle first, then reply.

**Before (buggy):**

```ts
      if (ac.signal.aborted) await reply("Cancelled.");
      else await reply(`${out || "(no output)"}\n\n— ${session.steps - stepsBefore} steps · est ${formatCost(session.costUsd)}`);
```

**Fix:**

```ts
      clearInterval(typing); running = null; // idle BEFORE the reply goes out: a fast follow-up must not be told "busy"
```

The same two lines (`clearInterval(typing); running = null;`) precede the error reply in the `catch` branch.

**Verify:** `tests/telegram.test.ts` under CPU load (the test also waits for each turn's footer before sending the next prompt).

---

## 22. `web_fetch` leaked private URLs to a third-party reader proxy

**Files:** `src/tools/netguard.ts` (new), `src/tools/index.ts`

**Problem.** A short JSON reply from `http://127.0.0.1:PORT/internal/api?token=SECRET123` was re-sent to `https://r.jina.ai/...` (verified), and any short reply from a public API triggered the same extra third-party request.

**Why.** The "thin content" fallback ran for every response under 80 characters regardless of type or host, and `fetchViaJina` had no privacy gate. Fix: one choke point (`canUseReaderProxy`) inside `fetchViaJina` that refuses private/internal hosts, credentials in the URL, and token-like query/fragment parameters; the fragment is stripped before sending; the thin-content retry is limited to HTML pages; `BROSAI_NO_READER_PROXY=1` disables the proxy entirely.

**Before (buggy):**

```ts
async function fetchViaJina(u: URL): Promise<{ text: string; truncated: boolean } | null> {
  try {
    const res = await fetch(`https://r.jina.ai/${u.toString()}`, {
      signal: AbortSignal.timeout(30_000),
```
```ts
        if (!usedJina && text.trim().length < 80) {
```

**Fix:**

```ts
/**
 * Decides whether a URL may be forwarded to a third-party reader proxy (r.jina.ai).
 * Anything that looks private or credential-bearing must never leave this machine.
 * Opt out completely with BROSAI_NO_READER_PROXY=1.
 */

const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".corp", ".intranet", ".localdomain", ".home.arpa"];

/** Query/fragment parameter names that usually carry credentials or one-time codes. */
const SENSITIVE_PARAM =
  /(^|[-_.])(token|tokens|key|secret|password|passwd|pwd|auth|authorization|signature|sig|session|sessionid|sid|code|credential|credentials|cred|jwt|bearer|otp|nonce|apikey|accesstoken|refreshtoken|authtoken|idtoken)([-_.]|$)|^x-amz-|^x-goog-|^x-ms-|^sv$|^se$|^sp$/i;

function ipv4Parts(h: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.every((n) => n <= 255) ? p : null;
}

function privateV4([a, b, c]: number[]): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||            // this-net, private, loopback, multicast/reserved
    (a === 100 && b >= 64 && b <= 127) ||                      // CGNAT
    (a === 169 && b === 254) ||                                // link-local / cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/** True when the host is not a public, resolvable internet name or address. */
export function isPrivateHost(hostname: string): boolean {
  let h = hostname.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) return true; // every IPv6 literal: never forward (private ranges, mapped IPv4, ...)
  if (h.includes(":")) return true;
  h = h.replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || PRIVATE_SUFFIXES.some((s) => h.endsWith(s))) return true;
  const v4 = ipv4Parts(h);
  if (v4) return privateV4(v4);
  if (!h.includes(".")) return true; // single-label names (intranet, nas, router) are internal
  return false;
}

/** True if any query or fragment parameter name looks like a credential. */
export function hasSensitiveParams(u: URL): boolean {
  const names: string[] = [];
  for (const k of u.searchParams.keys()) names.push(k);
  if (u.hash.length > 1) {
    const frag = u.hash.slice(1);
    if (frag.includes("=")) for (const part of frag.split("&")) names.push(decodeURIComponent(part.split("=")[0] ?? "").trim());
  }
  return names.some((n) => SENSITIVE_PARAM.test(n));
}

export function canUseReaderProxy(u: URL, env: Record<string, string | undefined> = process.env): boolean {
  if (env.BROSAI_NO_READER_PROXY === "1") return false;
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  if (isPrivateHost(u.hostname)) return false;
  if (hasSensitiveParams(u)) return false;
  return true;
}
```

In `src/tools/index.ts`:

```ts
async function fetchViaJina(u: URL): Promise<{ text: string; truncated: boolean } | null> {
  // Privacy gate: private hosts, credentials in the URL, or token-like parameters never go to a third party.
  if (!canUseReaderProxy(u)) return null;
  try {
    const target = new URL(u.toString());
    target.hash = ""; // fragments can carry tokens and are never needed server-side
    const res = await fetch(`https://r.jina.ai/${target.toString()}`, {
      signal: AbortSignal.timeout(30_000),
```
```ts
        let wasHtml = false; // only HTML pages are worth a reader-proxy retry; short JSON/text replies are simply short
            wasHtml = ct.includes("html") || looksLikeHtml(body.text);
        if (!usedJina && wasHtml && text.trim().length < 80) {
```

**Verify:** `tests/privacy.test.ts` (32-URL guard table + 10 mocked-network `web_fetch` cases: private/token/credential/fragment/intranet/opt-out, and that public thin HTML and 403 pages still use the proxy).

---

## 23. The workspace file list could be stale for 60 seconds

**Files:** `src/runtime.ts`, `src/tools/fast.ts`

**Problem.** A file created outside the agent (editor, git, another process) was invisible to `glob`/`grep` until a 60 s cache expired (verified: turn 2 listed only `a.txt` after `b.txt` was created between turns).

**Why.** The cache is only dropped by the agent's own mutating tools. Fix: also drop it at the start of every turn, and shorten the safety-net TTL to 15 s for edits made *during* a turn.

**Before (buggy):**

```ts
const FILE_LIST_TTL_MS = 60_000;
```

**Fix:**

```ts
const FILE_LIST_TTL_MS = 15_000; // runRuntimeTurn also drops the cache at the start of every turn
```
```ts
  // Files may have changed outside the agent (editor, git, other tools) since the last turn.
  invalidateFileListCache();
```

**Verify:** `tests/cache-logs.test.ts` (end-to-end through `runRuntimeTurn` with a mock LLM: turn 2 must see the out-of-band file).

---

## 24. Run logs: secrets on disk and no retention

**Files:** `src/runlog.ts`

**Problem.** `~/.brosai/logs` kept full prompts and tool outputs forever. Those can contain API keys, tokens, passwords and private keys (for example the output of `cat .env`), and the folder grew without bound.

**Why.** Raw strings were written as-is and nothing ever deleted a log. Fix: redact known credential shapes *before* serialising (so secrets inside nested JSON strings are caught), create files `0600`, rotate a session log above 25 MB, and prune by age (30 days) and total size (200 MB), always keeping the newest 20 files and the current one. Pruning runs at most once per process and once per 6 hours. Tunable with `BROSAI_LOG_RETENTION_DAYS` and `BROSAI_LOG_MAX_MB` (0 disables). Session files (`sessions/*.json`) are not covered.

**Before (buggy):**

```ts
    try { appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + "\n"); } catch {}
```

**Fix:**

```ts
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
```

In `createRunLogger`:

```ts
  pruneLogsOnce(file);
  rotateIfHuge(file);

  const write = (obj: Record<string, unknown>) => {
    // redact BEFORE serialising so secrets inside nested JSON strings are caught; 0600 on creation
    try { appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...(redactDeep(obj) as object) }) + "\n", { mode: 0o600 }); } catch {}
```

**Verify:** `tests/cache-logs.test.ts` (10 secret shapes, nested JSON, benign text untouched, mode 0600, rotation, age/size/protect/disable/env policies, only `*.jsonl` touched).
