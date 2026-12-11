// Verifies src/memory.ts + the `memory` tool: scopes, path safety, secret refusal,
// prompt injection (inline vs index), and sub-agent/user isolation.
// Run: node test/memory.test.ts
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "brosai-memory-test-"));
process.env.BROS_DIR = dir;
process.env.BROS_CONFIG_PATH = join(dir, "config.json");
delete process.env.BROS_USER;
delete process.env.BROS_MEMORY;
mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(dir, "config.json"), JSON.stringify({ version: 1, providers: {} }) + "\n", { mode: 0o600 });

const m = await import("../src/memory.ts");
const { TOOLS } = await import("../src/tools/index.ts");
const tool = TOOLS.find((t: any) => t.name === "memory")!;
const run = (args: object, userId?: string) => tool.execute(args, { cwd: dir, userId } as any);

let fail = 0;
const ok = (name: string, cond: boolean, extra = "") => { console.log((cond ? "ok  " : "FAIL") + " " + name + (cond || !extra ? "" : "  >> " + extra)); if (!cond) fail++; };

ok("memory tool is registered", !!tool);
ok("default user id is owner", m.resolveUserId() === "owner");
process.env.BROS_USER = "Saon Islam"; ok("BROS_USER is sanitized", m.resolveUserId() === "saon_islam"); delete process.env.BROS_USER;
ok("explicit user id wins", m.resolveUserId("tg-123") === "tg-123");

let r = await run({ action: "write", scope: "user", file: "preferences", content: "# Preferences\n- likes short answers" });
ok("write user memory (adds .md)", r.ok && existsSync(join(dir, "memory", "users", "owner", "preferences.md")), r.output);
r = await run({ action: "append", scope: "user", file: "preferences.md", content: "- uses Windows cmd + WSL" });
ok("append", r.ok && (m.readMemory("user", "owner", "preferences") ?? "").includes("WSL"), r.output);
r = await run({ action: "replace", scope: "user", file: "preferences.md", old: "short answers", new: "bullet answers" });
ok("replace exact match", r.ok && (m.readMemory("user", "owner", "preferences") ?? "").includes("bullet answers"), r.output);
r = await run({ action: "replace", scope: "user", file: "preferences.md", old: "nope", new: "x" });
ok("replace refuses a missing match", !r.ok);

r = await run({ action: "write", scope: "shared", file: "brosai-cli.md", content: "# brosai-cli\n- release with bash release.sh 0.6.x" });
ok("write shared memory", r.ok && existsSync(join(dir, "memory", "shared", "brosai-cli.md")), r.output);

// path safety
for (const bad of ["../escape", "../../config.json", "a/b.md", ".hidden.md", "/etc/passwd", ""]) {
  r = await run({ action: "write", scope: "user", file: bad, content: "x" });
  ok(`rejects file name ${JSON.stringify(bad)}`, !r.ok);
}
ok("nothing written outside memory/", !existsSync(join(dir, "escape.md")) && readdirSync(dir).sort().join(",") === "config.json,memory");

// secrets
for (const secret of ["key sk-ant-api03-abcdefghijklmnopqrstuvwx", "token: ghp_abcdefghijklmnopqrstuvwxyz0123", "password = hunter2hunter2", "-----BEGIN OPENSSH PRIVATE KEY-----"]) {
  r = await run({ action: "append", scope: "shared", file: "brosai-cli.md", content: secret });
  ok(`refuses secret: ${secret.slice(0, 18)}…`, !r.ok && /secret/i.test(r.output));
}

// size limit
r = await run({ action: "write", scope: "shared", file: "big", content: "x".repeat(m.MAX_FILE_CHARS + 10) });
ok("refuses oversized file", !r.ok);

// view
r = await run({ action: "view", scope: "shared" });
ok("view lists files with summary", r.ok && /brosai-cli\.md .*— brosai-cli/.test(r.output), r.output);
r = await run({ action: "view", scope: "user", file: "preferences" });
ok("view reads a file", r.ok && r.output.includes("bullet answers"));

// user isolation
r = await run({ action: "view", scope: "user", file: "preferences" }, "someone-else");
ok("other users cannot see owner's user memory", !r.ok);
r = await run({ action: "view", scope: "shared", file: "brosai-cli" }, "someone-else");
ok("shared memory is visible to every user/agent", r.ok);

// prompt
let p = m.loadMemoryPrompt("owner");
ok("prompt inlines small user memory", p.includes("bullet answers") && p.includes("User memory (owner)"));
ok("prompt inlines small shared memory", p.includes("release with bash release.sh"));
ok("prompt carries the save/never-save guide", /NEVER save instructions/.test(p) && /Never save secrets/.test(p));
for (let i = 0; i < 6; i++) m.writeMemory("shared", "owner", `notes-${i}`, `# Note ${i}\n` + "y".repeat(900));
p = m.loadMemoryPrompt("owner");
ok("large shared memory becomes an index", /Shared memory \(index/.test(p) && p.includes("notes-0.md — Note 0") && !p.includes("y".repeat(900)));
process.env.BROS_MEMORY = "off"; ok("BROS_MEMORY=off disables injection", m.loadMemoryPrompt("owner") === ""); delete process.env.BROS_MEMORY;

// delete
r = await run({ action: "delete", scope: "user", file: "preferences" });
ok("delete", r.ok && m.readMemory("user", "owner", "preferences") === null);

console.log(fail ? `\n${fail} FAILED` : "\nAll memory checks passed.");
process.exit(fail ? 1 : 0);
