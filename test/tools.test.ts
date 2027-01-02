import { shellInvocation } from "../src/tools/fast.ts";
import { execSync } from "node:child_process";
// Tool-layer integration tests: every hermetic tool in TOOLS, driven through
// the real runTool() dispatch the agent uses, against a temp workspace.
// Network-dependent tools (web_fetch) run against a local server through
// netguard's explicit test-only escape hatch; web_search/generate_image/
// design_audit/connect_service need the internet or a browser and are not
// exercised here (their guards are covered in security.test.ts /
// design-audit.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync, createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer, type Server } from "node:http";
import { TOOLS, runTool, toolSpecs, safePath, imageSourceOrder, type ToolContext } from "../src/tools/index.ts";
import { inputHint, softInputHint } from "../src/tools/helpers.ts";
import { invalidateFileListCache } from "../src/tools/fast.ts";

// Hermetic: never touch the real ~/.brosai (skills, memory, config).
const HOME_DIR = mkdtempSync(join(tmpdir(), "brosai-tools-home-"));
process.env.BROS_DIR = HOME_DIR;
process.env.BROS_CONFIG_PATH = join(HOME_DIR, "config.json");

const isWin = process.platform === "win32";

function workspace(name: string): string {
  const d = mkdtempSync(join(tmpdir(), `brosai-tools-${name}-`));
  return d;
}
function ctxFor(cwd: string, extra: Partial<ToolContext> = {}): ToolContext {
  return { cwd, ...extra };
}
async function call(name: string, args: object, ctx: ToolContext) {
  return runTool(name, JSON.stringify(args), ctx);
}
function write(ws: string, rel: string, content: string) {
  const p = join(ws, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content);
  return p;
}

/* ------------------------------------------------------------------ */
/* Registry invariants                                                 */
/* ------------------------------------------------------------------ */

test("tool registry: every tool is well-formed and uniquely named", () => {
  const names = TOOLS.map((t) => t.name);
  assert.equal(new Set(names).size, names.length, "duplicate tool names");
  for (const t of TOOLS) {
    assert.ok(t.name && typeof t.name === "string", "name");
    assert.ok(t.description.length > 10, `${t.name}: description too short`);
    assert.equal(typeof t.execute, "function", `${t.name}: execute`);
    assert.equal(t.parameters.type, "object", `${t.name}: parameters.type`);
    assert.ok(t.parameters.properties && typeof t.parameters.properties === "object", `${t.name}: properties`);
  }
  const specs = toolSpecs();
  assert.equal(specs.length, TOOLS.length);
  assert.deepEqual(specs.map((s) => s.name), names);
  // Specs sent to providers must not leak server-only fields.
  assert.ok(!("execute" in (specs[0] as Record<string, unknown>)));
});

test("runTool: unknown tool, bad JSON, and thrown errors are reported, not raised", async () => {
  const ws = workspace("dispatch");
  const ctx = ctxFor(ws);
  const unknown = await runTool("nope", "{}", ctx);
  assert.equal(unknown.ok, false);
  assert.match(unknown.output, /Unknown tool: nope/);

  const badJson = await runTool("read_file", "{not json", ctx);
  assert.equal(badJson.ok, false);
  assert.match(badJson.output, /Invalid JSON arguments/);

  // A tool that throws is caught and converted to ok:false.
  const exploding = {
    name: "boom",
    description: "test-only",
    parameters: { type: "object", properties: {} },
    execute: async () => { throw new Error("kaboom"); },
  };
  const r = await runTool("boom", "{}", { ...ctx, toolDefs: [exploding] });
  assert.equal(r.ok, false);
  assert.match(r.output, /Tool error: kaboom/);
});

/* ------------------------------------------------------------------ */
/* Sandbox: safePath                                                   */
/* ------------------------------------------------------------------ */

test("safePath: blocks ../ escapes, absolute paths outside, and symlink escapes", async () => {
  const ws = workspace("sandbox");
  const ctx = ctxFor(ws);

  assert.equal(safePath(ctx, "sub/file.txt"), join(ws, "sub/file.txt"));
  assert.throws(() => safePath(ctx, "../escape.txt"), /Path escapes workspace/);
  assert.throws(() => safePath(ctx, "../../etc/passwd"), /Path escapes workspace/);
  assert.throws(() => safePath(ctx, resolve(tmpdir(), "outside.txt")), /Path escapes workspace/);
  assert.equal(safePath(ctx, "."), resolve(ws));

  // A symlink inside the workspace pointing outside must not be followed.
  const outside = mkdtempSync(join(tmpdir(), "brosai-outside-"));
  writeFileSync(join(outside, "secret.txt"), "top secret");
  try {
    symlinkSync(outside, join(ws, "link"), isWin ? "junction" : "dir");
    assert.throws(() => safePath(ctx, "link/secret.txt"), /symlink/);
  } catch (e) {
    // Symlink creation needs privilege on Windows; skip that assertion only.
    if (!isWin) throw e;
  }
  rmSync(outside, { recursive: true, force: true });
});

test("tools refuse writes outside the workspace", async () => {
  const ws = workspace("sandbox-write");
  const ctx = ctxFor(ws);
  const r = await call("write_file", { path: "../escape.txt", content: "nope" }, ctx);
  assert.equal(r.ok, false);
  assert.match(r.output, /Tool error: Path escapes workspace/);
  assert.equal(existsSync(join(ws, "..", "escape.txt")), false);
});

/* ------------------------------------------------------------------ */
/* File tools                                                          */
/* ------------------------------------------------------------------ */

test("read_file: line numbers, paging, missing file, binary, empty, directory", async () => {
  const ws = workspace("read");
  write(ws, "notes.txt", "alpha\nbeta\ngamma\ndelta\nepsilon\n");
  const ctx = ctxFor(ws);

  const all = await call("read_file", { path: "notes.txt" }, ctx);
  assert.equal(all.ok, true);
  assert.match(all.output, /^1\talpha\n2\tbeta\n3\tgamma\n4\tdelta\n5\tepsilon$/);

  const page = await call("read_file", { path: "notes.txt", offset: 3, limit: 2 }, ctx);
  assert.equal(page.ok, true);
  // Paged reads announce where to continue.
  assert.match(page.output, /^3\tgamma\n4\tdelta\n…\[more lines available; continue with offset=5\]$/);

  const beyond = await call("read_file", { path: "notes.txt", offset: 99 }, ctx);
  assert.equal(beyond.ok, true);
  assert.match(beyond.output, /no lines in range/);

  const missing = await call("read_file", { path: "nope.txt" }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.output, /File not found: nope\.txt/);

  const dir = await call("read_file", { path: "." }, ctx);
  assert.equal(dir.ok, false);
  assert.match(dir.output, /is a directory/);

  write(ws, "empty.txt", "");
  const empty = await call("read_file", { path: "empty.txt" }, ctx);
  assert.equal(empty.ok, true);
  assert.equal(empty.output, "(empty file)");

  writeFileSync(join(ws, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff]));
  const bin = await call("read_file", { path: "blob.bin" }, ctx);
  assert.equal(bin.ok, false);
  assert.match(bin.output, /binary file/);
});

test("write_file: creates parent dirs, reports bytes, overwrites", async () => {
  const ws = workspace("write");
  const ctx = ctxFor(ws);
  const r = await call("write_file", { path: "deep/nested/a.txt", content: "hello" }, ctx);
  assert.equal(r.ok, true);
  assert.match(r.output, /Wrote deep[\\/]nested[\\/]a\.txt \(5 bytes\)/);
  assert.equal(readFileSync(join(ws, "deep/nested/a.txt"), "utf8"), "hello");

  const r2 = await call("write_file", { path: "deep/nested/a.txt", content: "hello world" }, ctx);
  assert.equal(r2.ok, true);
  assert.equal(readFileSync(join(ws, "deep/nested/a.txt"), "utf8"), "hello world");
});

test("edit_file: unique replace, ambiguous, missing, empty, CRLF, guttered old_string", async () => {
  const ws = workspace("edit");
  write(ws, "code.ts", "const a = 1;\nconst b = 2;\nconst a = 1;\n");
  const ctx = ctxFor(ws);

  // ambiguous: "const a = 1;" appears twice
  const amb = await call("edit_file", { path: "code.ts", old_string: "const a = 1;", new_string: "const a = 9;" }, ctx);
  assert.equal(amb.ok, false);
  assert.match(amb.output, /appears 2 times/);

  const ok = await call("edit_file", { path: "code.ts", old_string: "const b = 2;", new_string: "const b = 3;" }, ctx);
  assert.equal(ok.ok, true);
  assert.equal(readFileSync(join(ws, "code.ts"), "utf8"), "const a = 1;\nconst b = 3;\nconst a = 1;\n");

  const missing = await call("edit_file", { path: "code.ts", old_string: "not present anywhere", new_string: "x" }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.output, /not found/);

  const empty = await call("edit_file", { path: "code.ts", old_string: "", new_string: "x" }, ctx);
  assert.equal(empty.ok, false);
  assert.match(empty.output, /must not be empty/);

  const noFile = await call("edit_file", { path: "ghost.ts", old_string: "x", new_string: "y" }, ctx);
  assert.equal(noFile.ok, false);
  assert.match(noFile.output, /File not found/);

  // read_file gutters ("N\t") copied into old_string are tolerated
  const guttered = await call("edit_file", { path: "code.ts", old_string: "2\tconst b = 3;", new_string: "const b = 4;" }, ctx);
  assert.equal(guttered.ok, true);
  assert.match(readFileSync(join(ws, "code.ts"), "utf8"), /const b = 4;/);

  // CRLF files stay CRLF
  writeFileSync(join(ws, "crlf.txt"), "one\r\ntwo\r\nthree\r\n", "utf8");
  const crlf = await call("edit_file", { path: "crlf.txt", old_string: "two", new_string: "TWO" }, ctx);
  assert.equal(crlf.ok, true);
  assert.equal(readFileSync(join(ws, "crlf.txt"), "utf8"), "one\r\nTWO\r\nthree\r\n");
});

test("move_file: moves, creates parents, refuses missing source and existing dest", async () => {
  const ws = workspace("move");
  write(ws, "a.txt", "data");
  write(ws, "b.txt", "other");
  const ctx = ctxFor(ws);

  const r = await call("move_file", { from: "a.txt", to: "sub/c.txt" }, ctx);
  assert.equal(r.ok, true);
  assert.equal(existsSync(join(ws, "a.txt")), false);
  assert.equal(readFileSync(join(ws, "sub/c.txt"), "utf8"), "data");

  const taken = await call("move_file", { from: "sub/c.txt", to: "b.txt" }, ctx);
  assert.equal(taken.ok, false);
  assert.match(taken.output, /Destination exists/);

  const missing = await call("move_file", { from: "ghost.txt", to: "x.txt" }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.output, /Not found/);
});

test("list_dir: hidden files skipped, dirs first, recursive flag, file target", async () => {
  const ws = workspace("list");
  write(ws, "src/index.ts", "x");
  write(ws, "src/util.ts", "x");
  write(ws, "README.md", "x");
  write(ws, ".hidden", "x");
  write(ws, ".env.example", "x");
  const ctx = ctxFor(ws);

  const top = await call("list_dir", {}, ctx);
  assert.equal(top.ok, true);
  assert.match(top.output, /^src\/$/m);
  assert.match(top.output, /README\.md/);
  assert.match(top.output, /\.env\.example/);
  assert.doesNotMatch(top.output, /\.hidden/);

  const rec = await call("list_dir", { recursive: true }, ctx);
  assert.match(rec.output, /src\/\n {2}index\.ts/);
  assert.match(rec.output, /util\.ts/);

  const sub = await call("list_dir", { path: "src" }, ctx);
  assert.match(sub.output, /index\.ts/);
  assert.doesNotMatch(sub.output, /README\.md/);

  const file = await call("list_dir", { path: "README.md" }, ctx);
  assert.equal(file.ok, true);
  assert.match(file.output, /README\.md.*bytes/);

  const missing = await call("list_dir", { path: "nope" }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.output, /Not found/);
});

test("glob: basename patterns match anywhere, slashes anchor, gitignored skipped", async () => {
  const ws = workspace("glob");
  write(ws, "src/a.ts", "x");
  write(ws, "src/deep/b.ts", "x");
  write(ws, "src/deep/c.md", "x");
  write(ws, "top.ts", "x");
  write(ws, ".gitignore", "ignored.log\n");
  write(ws, "ignored.log", "x");
  invalidateFileListCache();
  const ctx = ctxFor(ws);

  const ts = await call("glob", { pattern: "*.ts" }, ctx);
  assert.equal(ts.ok, true);
  for (const f of ["src/a.ts", "src/deep/b.ts", "top.ts"]) assert.ok(ts.output.split("\n").includes(f), `missing ${f} in: ${ts.output}`);

  const anchored = await call("glob", { pattern: "src/*.ts" }, ctx);
  assert.equal(anchored.ok, true);
  assert.ok(anchored.output.split("\n").includes("src/a.ts"));
  assert.ok(!anchored.output.split("\n").includes("src/deep/b.ts"), "src/*.ts must not cross directories");

  const recursive = await call("glob", { pattern: "src/**/*.ts" }, ctx);
  assert.ok(recursive.output.split("\n").includes("src/deep/b.ts"));

  const none = await call("glob", { pattern: "*.zzz" }, ctx);
  assert.equal(none.ok, true);
  assert.match(none.output, /^No matches/);

  const ignored = await call("glob", { pattern: "*.log" }, ctx);
  assert.match(ignored.output, /^No matches/, "gitignored files must be excluded");
});

test("glob: braces, classes, path forms, case, path arg, deleted and ignored-parent", async () => {
  const ws = workspace("glob2");
  for (const f of ["src/a.ts", "src/b.tsx", "src/c.js", "src/gone.ts", "app/[id]/page.tsx", "README.md"]) write(ws, f, "x");
  execSync("git init -q && git add -A", { cwd: ws });
  rmSync(join(ws, "src/gone.ts"));
  const ctx = ctxFor(ws);
  const find = async (args: object) => {
    invalidateFileListCache();
    return (await call("glob", args, ctx)).output.split("\n").sort().join();
  };

  assert.equal(await find({ pattern: "src/**/*.{ts,tsx}" }), "src/a.ts,src/b.tsx");
  assert.equal(await find({ pattern: "src/*.[tj]s" }), "src/a.ts,src/c.js");
  assert.equal(await find({ pattern: "app/[id]/*.tsx" }), "app/[id]/page.tsx");
  for (const pattern of ["./src/*.ts", "src\\*.ts", join(ws, "src/*.ts")]) assert.equal(await find({ pattern }), "src/a.ts", pattern);
  assert.equal(await find({ pattern: "src/" }), "src/a.ts,src/b.tsx,src/c.js");
  assert.equal(await find({ pattern: "readme.md" }), "README.md");
  assert.equal(await find({ pattern: "*.ts", path: "src" }), "src/a.ts");

  write(ws, ".gitignore", "proj/\n");
  write(ws, "proj/x.ts", "x");
  invalidateFileListCache();
  assert.equal((await call("glob", { pattern: "*.ts" }, ctxFor(join(ws, "proj")))).output, "x.ts");
});

test("grep: matches, case, glob filter, files_only, bad regex, missing path", async () => {
  const ws = workspace("grep");
  write(ws, "a.ts", "const needle = 1;\nconst hay = 2;\n");
  write(ws, "b.md", "Needle in markdown\n");
  write(ws, "sub/c.ts", "needle again\n");
  const ctx = ctxFor(ws);

  const hits = await call("grep", { pattern: "needle" }, ctx);
  assert.equal(hits.ok, true);
  assert.match(hits.output, /a\.ts:1:const needle = 1;/);
  assert.match(hits.output, /sub\/c\.ts:1:needle again/);
  assert.doesNotMatch(hits.output, /Needle in markdown/, "case-sensitive by default");

  const ci = await call("grep", { pattern: "needle", ignore_case: true }, ctx);
  assert.match(ci.output, /b\.md:1:Needle in markdown/);

  const onlyTs = await call("grep", { pattern: "needle", glob: "*.ts" }, ctx);
  assert.doesNotMatch(onlyTs.output, /b\.md/);

  const filesOnly = await call("grep", { pattern: "needle", files_only: true }, ctx);
  assert.equal(filesOnly.ok, true);
  assert.ok(filesOnly.output.split("\n").every((l) => !l.includes("const needle")), "files_only must omit content lines");

  const bad = await call("grep", { pattern: "(unclosed" }, ctx);
  assert.equal(bad.ok, false);
  assert.match(bad.output, /Bad regex/);

  const missing = await call("grep", { pattern: "x", path: "nope" }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.output, /Not found/);

  const escaped = await call("grep", { pattern: "x", path: "../outside" }, ctx);
  assert.equal(escaped.ok, false);
  assert.match(escaped.output, /Tool error: Path escapes workspace/);
});

/* ------------------------------------------------------------------ */
/* Shell                                                               */
/* ------------------------------------------------------------------ */

test("run_command: stdout + exit code, approval gate, git add -A guard, timeout", async () => {
  const ws = workspace("shell");
  const echo = isWin ? "echo hello-from-tool" : "printf 'hello-from-tool'";
  const ok = await call("run_command", { command: echo }, ctxFor(ws));
  assert.equal(ok.ok, true);
  assert.match(ok.output, /hello-from-tool/);
  assert.match(ok.output, /\[exit 0\]/);

  // Non-zero exit must be reported as failure. (A script file, not `node -e
  // "..."`: cmd.exe mangles nested quotes, so inline -e is not a reliable
  // exit-code probe on Windows.)
  const exitScript = write(ws, "exit3.js", "process.exit(3);\n");
  const fail = isWin
    ? await call("run_command", { command: `node ${exitScript}` }, ctxFor(ws))
    : await call("run_command", { command: "exit 3" }, ctxFor(ws));
  assert.equal(fail.ok, false);
  assert.match(fail.output, /\[exit 3\]/);

  // Approval gate: denied commands never run.
  const denied = await call("run_command", { command: "echo should-not-run" }, ctxFor(ws, { approve: () => false }));
  assert.equal(denied.ok, false);
  assert.match(denied.output, /denied by user/);
  const allowed = await call("run_command", { command: isWin ? "echo approved-ok" : "printf approved-ok" }, ctxFor(ws, { approve: () => true }));
  assert.equal(allowed.ok, true);
  assert.match(allowed.output, /approved-ok/);

  // `git add -A` from a subdirectory of a repo is blocked (it stages the whole repo).
  const repo = workspace("shell-repo");
  write(repo, "f.txt", "x");
  const init = await call("run_command", { command: "git init -q && git config user.email t@t && git config user.name t" }, ctxFor(repo));
  assert.equal(init.ok, true);
  mkdirSync(join(repo, "sub"));
  const blocked = await call("run_command", { command: "git add -A" }, ctxFor(join(repo, "sub")));
  assert.equal(blocked.ok, false);
  assert.match(blocked.output, /Blocked: `git add -A`/);

  // Timeout kills a hung command (short timeout, generous margin).
  const hung = await call("run_command", { command: isWin ? "ping -n 30 127.0.0.1 >nul" : "sleep 30", timeout_ms: 1500 }, ctxFor(ws));
  assert.equal(hung.ok, false);
  assert.match(hung.output, /timed out/);
});

test("inputHint: refuses cmd-only syntax up front with the fix spelled out", () => {
  // These are the real traps from ~60% of logged run_command failures.
  assert.match(inputHint("cd /d C:\\repo && dir"), /cd \/d/);
  assert.match(inputHint("cd /c/Users/saonb/brosai-cli && git status"), /Unix-style paths/);
  assert.match(inputHint("cd /workspace && pwd"), /Unix-style paths/);
  assert.match(inputHint('python -c "\nimport os\nprint(1)"'), /temp \.py file/);
  assert.match(inputHint("python3 << 'PYEOF'\nprint(1)\nPYEOF"), /heredoc/);
  assert.match(inputHint("apt-get install -y tesseract-ocr"), /no apt on Windows/);
  // Legitimate commands must pass untouched.
  assert.equal(inputHint("cd brosai-cli && npm test"), "");
  assert.equal(inputHint("python script.py && dir /b"), "");
  assert.equal(inputHint("echo hi"), "");
  // Non-Windows: input-based refusal is disabled entirely.
  if (process.platform !== "win32") {
    assert.equal(inputHint("cd /d C:\\repo && dir"), "");
    assert.equal(inputHint("cd /workspace && pwd"), "");
  }
});

test("softInputHint: appended after a Git Bash retry explains mixed toolsets", () => {
  assert.match(softInputHint("where ffmpeg 2>nul & echo done"), /file literally named `nul`/);
  assert.match(softInputHint('findstr /n "x" f.ts | head -5'), /one toolset only/);
  assert.match(softInputHint("python3 -V"), /use `python`/);
  assert.equal(softInputHint("git status && npm test"), "");
});

test("run_command: input-trap refusal runs through the real dispatch", async () => {
  const ws = workspace("shell-traps");
  if (!isWin) return; // refusals are Windows-only by design
  const cdD = await call("run_command", { command: "cd /d C:\\nope && dir" }, ctxFor(ws));
  assert.equal(cdD.ok, false);
  assert.match(cdD.output, /cd \/d/);
  const py = await call("run_command", { command: 'python3 -c "\nprint(1)"' }, ctxFor(ws));
  assert.equal(py.ok, false);
  assert.match(py.output, /temp \.py file/);
  // ...and a clean command still executes normally beside them.
  const fine = await call("run_command", { command: "echo trap-test-ok" }, ctxFor(ws));
  assert.equal(fine.ok, true);
  assert.match(fine.output, /trap-test-ok/);
});

/* ------------------------------------------------------------------ */
/* apply_patch                                                         */
/* ------------------------------------------------------------------ */

test("apply_patch: add/update/delete/move, context miss, missing marker", async () => {
  const ws = workspace("patch");
  const ctx = ctxFor(ws);

  const add = await call("apply_patch", {
    patch: "*** Begin Patch\n*** Add File: src/new.ts\n+const x = 1;\n+export default x;\n*** End Patch",
  }, ctx);
  assert.equal(add.ok, true);
  assert.match(add.output, /^\+ src[\\/]new\.ts$/m);
  assert.equal(readFileSync(join(ws, "src/new.ts"), "utf8"), "const x = 1;\nexport default x;\n");

  const upd = await call("apply_patch", {
    patch: "*** Begin Patch\n*** Update File: src/new.ts\n@@\n const x = 1;\n-export default x;\n+export default x + 1;\n*** End Patch",
  }, ctx);
  assert.equal(upd.ok, true);
  assert.equal(readFileSync(join(ws, "src/new.ts"), "utf8"), "const x = 1;\nexport default x + 1;\n");

  const miss = await call("apply_patch", {
    patch: "*** Begin Patch\n*** Update File: src/new.ts\n@@\n-this line does not exist\n+replacement\n*** End Patch",
  }, ctx);
  assert.equal(miss.ok, false);
  assert.match(miss.output, /hunk context not found/);

  const mv = await call("apply_patch", {
    patch: "*** Begin Patch\n*** Update File: src/new.ts\n*** Move to: src/moved.ts\n@@\n const x = 1;\n-export default x + 1;\n+export default x + 2;\n*** End Patch",
  }, ctx);
  assert.equal(mv.ok, true);
  assert.equal(existsSync(join(ws, "src/new.ts")), false);
  assert.equal(readFileSync(join(ws, "src/moved.ts"), "utf8"), "const x = 1;\nexport default x + 2;\n");

  const del = await call("apply_patch", { patch: "*** Begin Patch\n*** Delete File: src/moved.ts\n*** End Patch" }, ctx);
  assert.equal(del.ok, true);
  assert.equal(existsSync(join(ws, "src/moved.ts")), false);

  const noMarker = await call("apply_patch", { patch: "just some text" }, ctx);
  assert.equal(noMarker.ok, false);
  assert.match(noMarker.output, /Missing '\*\*\* Begin Patch' marker/);

  const escape = await call("apply_patch", { patch: "*** Begin Patch\n*** Add File: ../evil.txt\n+x\n*** End Patch" }, ctx);
  assert.equal(escape.ok, false);
  assert.match(escape.output, /Path escapes workspace/);
  assert.equal(existsSync(join(ws, "..", "evil.txt")), false);
});

/* ------------------------------------------------------------------ */
/* Session / meta tools                                                */
/* ------------------------------------------------------------------ */

test("todo_write: normalizes, caps, replaces the list, reports progress", async () => {
  const ws = workspace("todo");
  const ctx: ToolContext = { cwd: ws, todos: [] };
  const r = await call("todo_write", {
    todos: [
      { content: "first", status: "completed" },
      { content: "second", status: "in_progress" },
      { content: "", status: "pending" },
      { content: "bad status", status: "weird" },
    ],
  }, ctx);
  assert.equal(r.ok, true);
  assert.match(r.output, /Todos updated: 1\/3 completed, active: second/);
  assert.deepEqual(ctx.todos, [
    { content: "first", status: "completed" },
    { content: "second", status: "in_progress" },
    { content: "bad status", status: "pending" },
  ]);

  const again = await call("todo_write", { todos: [{ content: "only one", status: "pending" }] }, ctx);
  assert.equal(again.ok, true);
  assert.equal(ctx.todos?.length, 1, "todo_write replaces, never appends");
});

test("ask_question: no-user fallback, answer, declined, empty question", async () => {
  const ws = workspace("ask");
  const noUser = await call("ask_question", { question: "Pick one?" }, ctxFor(ws));
  assert.equal(noUser.ok, true);
  assert.match(noUser.output, /No interactive user available/);

  const answered = await call("ask_question", { question: "Pick one?", options: ["a", "b"] }, ctxFor(ws, { ask: async () => "b" }));
  assert.equal(answered.ok, true);
  assert.equal(answered.output, "User answered: b");

  const declined = await call("ask_question", { question: "Pick one?" }, ctxFor(ws, { ask: async () => null }));
  assert.equal(declined.ok, true);
  assert.match(declined.output, /did not answer/);

  const empty = await call("ask_question", { question: "   " }, ctxFor(ws));
  assert.equal(empty.ok, false);
  assert.match(empty.output, /question is required/);
});

test("spawn_agent: requires a prompt and a subagent host", async () => {
  const ws = workspace("spawn");
  const noHost = await call("spawn_agent", { prompt: "do a thing" }, ctxFor(ws));
  assert.equal(noHost.ok, false);
  assert.match(noHost.output, /not available/);

  const noPrompt = await call("spawn_agent", { prompt: "  " }, ctxFor(ws, { subagent: async () => "x" }));
  assert.equal(noPrompt.ok, false);
  assert.match(noPrompt.output, /requires a prompt/);

  const seen: [string, boolean][] = [];
  const r = await call("spawn_agent", { prompt: "research X", read_only: true }, ctxFor(ws, {
    subagent: async (p, ro) => { seen.push([p, ro]); return "report"; },
  }));
  assert.equal(r.ok, true);
  assert.equal(r.output, "report");
  assert.deepEqual(seen, [["research X", true]]);
});

test("load_tools: loads groups by name, reports duplicates and unknown", async () => {
  const ws = workspace("loadtools");
  const ctx: ToolContext = { cwd: ws, loadedTools: new Set() };
  const r = await call("load_tools", { tools: ["web"] }, ctx);
  assert.equal(r.ok, true);
  assert.match(r.output, /web: loaded — web_fetch, web_search/);
  assert.ok(ctx.loadedTools!.has("web"));

  const again = await call("load_tools", { tools: ["web"] }, ctx);
  assert.match(again.output, /already loaded/);

  const single = await call("load_tools", { tools: ["design_audit"] }, ctx);
  assert.match(single.output, /design_audit: loaded \(from group design\)/);

  const always = await call("load_tools", { tools: ["read_file"] }, ctx);
  assert.match(always.output, /read_file: always available/);

  const bad = await call("load_tools", { tools: ["nope"] }, ctx);
  assert.equal(bad.ok, false);
  assert.match(bad.output, /Unknown tool or group: nope/);

  const empty = await call("load_tools", { tools: [] }, ctx);
  assert.equal(empty.ok, false);
});

test("load_skill: reads project skills, shadows globals, blocks escapes", async () => {
  const ws = workspace("skills");
  const skillDir = join(ws, ".brosai", "skills", "demo-skill");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), "# Demo Skill\nDo the demo thing.\n");
  mkdirSync(join(skillDir, "references"), { recursive: true });
  writeFileSync(join(skillDir, "references", "api.md"), "API reference here.");
  writeFileSync(join(ws, "outside.md"), "secret outside");
  const ctx = ctxFor(ws);

  const r = await call("load_skill", { name: "demo-skill" }, ctx);
  assert.equal(r.ok, true);
  assert.match(r.output, /--- demo-skill\/SKILL\.md ---/);
  assert.match(r.output, /Do the demo thing\./);

  const ref = await call("load_skill", { name: "demo-skill", path: "references/api.md" }, ctx);
  assert.equal(ref.ok, true);
  assert.match(ref.output, /API reference here\./);

  const escape = await call("load_skill", { name: "demo-skill", path: "../../outside.md" }, ctx);
  assert.equal(escape.ok, false);
  assert.match(escape.output, /escapes the skill directory/);

  const badName = await call("load_skill", { name: "../etc" }, ctx);
  assert.equal(badName.ok, false);
  assert.match(badName.output, /Invalid skill name/);

  const missing = await call("load_skill", { name: "ghost-skill" }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.output, /Skill not found: ghost-skill/);
});

/* ------------------------------------------------------------------ */
/* web_fetch against a local server (netguard escape hatch)            */
/* ------------------------------------------------------------------ */

async function localServer(handler: (req: { url?: string }, res: { writeHead: (c: number, h?: object) => void; end: (b?: string) => void; setHeader: (k: string, v: string) => void }) => void): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => handler(req, res as any));
  await new Promise<void>((r) => server.listen(0, () => r()));
  const port = (server.address() as { port: number }).port;
  return { server, origin: `http://127.0.0.1:${port}` };
}

test("web_fetch: strips HTML, rejects private hosts, caps output, caches", async () => {
  process.env.BROS_NETGUARD_ALLOW_LOCAL = "1";
  const { server, origin } = await localServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body><h1>Hello</h1><p>World &amp; friends</p><script>var x=1;</script></body></html>");
  });
  try {
    const ws = workspace("webfetch");
    const ctx: ToolContext = { cwd: ws, _netAllowLocal: [origin] } as ToolContext & { _netAllowLocal: string[] };
    const r = await call("web_fetch", { url: `${origin}/page` }, ctx);
    assert.equal(r.ok, true, r.output);
    assert.match(r.output, /Hello/);
    assert.match(r.output, /World & friends/);
    assert.doesNotMatch(r.output, /var x=1/, "script tags must be stripped");

    const capped = await call("web_fetch", { url: `${origin}/page`, max_chars: 8 }, ctx);
    assert.match(capped.output, /…\[truncated \d+ chars\]/);

    // Second call is served from cache even after the server is gone.
    server.close();
    const cached = await call("web_fetch", { url: `${origin}/page` }, ctx);
    assert.equal(cached.ok, true);
    assert.match(cached.output, /Hello/);
  } finally {
    server.close();
    delete process.env.BROS_NETGUARD_ALLOW_LOCAL;
  }
});

test("web_fetch: bad URL, non-http protocol, loopback blocked without hatch", async () => {
  const ws = workspace("webfetch-guard");
  const ctx = ctxFor(ws);
  const bad = await call("web_fetch", { url: "not a url" }, ctx);
  assert.equal(bad.ok, false);
  assert.match(bad.output, /Bad URL/);

  const proto = await call("web_fetch", { url: "file:///etc/passwd" }, ctx);
  assert.equal(proto.ok, false);
  assert.match(proto.output, /Only http\/https/);

  const loopback = await call("web_fetch", { url: "http://127.0.0.1:9/nope" }, ctx);
  assert.equal(loopback.ok, false);
  assert.match(loopback.output, /blocked/);
});

/* ------------------------------------------------------------------ */
/* generate_image source priority                                       */
/* ------------------------------------------------------------------ */

test("generate_image: keyless Pollinations is only ever a fallback, never first", () => {
  // Default (no source): keyed Pollinations -> Cloudflare -> keyless (last resort).
  assert.deepEqual(imageSourceOrder(undefined), ["pollinations-keyed", "cloudflare", "pollinations"]);
  assert.deepEqual(imageSourceOrder(""), ["pollinations-keyed", "cloudflare", "pollinations"]);

  // Forcing cloudflare or keyed pollinations puts that source first, keyless last.
  assert.deepEqual(imageSourceOrder("cloudflare"), ["cloudflare", "pollinations-keyed", "pollinations"]);
  assert.deepEqual(imageSourceOrder("pollinations-keyed"), ["pollinations-keyed", "cloudflare", "pollinations"]);

  // In every ordering, keyless "pollinations" is the final element (only used when
  // the keyed/Cloudflare sources fail or are unconfigured).
  for (const o of [imageSourceOrder(undefined), imageSourceOrder("cloudflare"), imageSourceOrder("pollinations-keyed")]) {
    assert.equal(o[o.length - 1], "pollinations", "keyless must always be last");
  }
});

test("shellInvocation: cmd.exe gets the command line verbatim (quotes intact)", () => {
  const cmd = 'git commit -m "fix: two words"';
  const win = shellInvocation(cmd, true);
  assert.equal(win.verbatim, true);
  assert.equal(win.args.at(-1), `"chcp 65001>nul & ${cmd}"`);
  assert.deepEqual(shellInvocation(cmd, false).args, ["-c", cmd]);
});
