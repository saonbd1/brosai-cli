---
name: brosai-fix-playbook
description: Verify or re-apply the BrosAi fix set (allowlist injection, edit_file $ bug, cancel history, symlink sandbox, fast tools, web busy lock, update overwrite). Use after merges or when editing tools, agent, allow, web, update, doctor.
---

# BrosAi fix playbook

Use after a merge/overwrite, before a release, or when touching `src/tools/*`, `src/agent.ts`, `src/allow.ts`, `src/web.ts`, `src/update.ts`, `src/doctor.ts`.

## First, verify (30 seconds)

```
bash skills/brosai-fix-playbook/check.sh       # prints MISS for every absent fix
bash skills/brosai-fix-playbook/run-tests.sh   # needs Node >= 22.18
```

Full problem / cause / before / fix code for each item: read `skills/brosai-fix-playbook/reference.md` in the BrosAi repo (not injected into the prompt; open it on demand). Section number = number below.

Install just this short file as a skill with `brosai skills add brosai-fix-playbook skills/brosai-fix-playbook/SKILL.md`; the scripts and `reference.md` stay in the repo.

## Fixes

1. Allowlist injection: `npm test*` approved `npm test; rm -rf ~` → reject `SHELL_META` in `isAllowlisted`.
2. Allowlist `?` never matched → escape all regex chars first, then restore `\*` / `\?`.
3. `edit_file` corrupted `$&` / `$1`, failed on CRLF → `indexOf` + `slice`, never `String.replace` with model text.
4. Ctrl+C left unanswered tool_calls → every call gets a tool message.
5. Edits dropped `+x` → `writeAtomic` keeps the mode.
6. Symlink escape, `..foo` rejected → `isInside` by segments + `realish` realpath check.
7. Read-only list leaked keys / ran programs → trim list; block config paths, `--pre`, `--output`.
8. `install.sh` fetched a Linux binary on macOS → exit with a hint.
9. `glob`/`grep` slow, no dotfiles, `*.ts` matched nothing → `git ls-files` or walk, basename globs.
10. `grep` → ripgrep if present (`-e pat -- path`), else async JS; rg exit 2 falls back.
11. `read_file` → stream a line range, reject binary, cap line length.
12. `run_command` → `runShell`: stdin closed, process-group kill, abort signal, head+tail output, login PATH once.
13. `web_fetch` → `readBodyCapped` (2 MB).
14. Parallel read-only tool calls (`parallelSafe` + `Promise.all`), order preserved.
15. Merge mishap: patched file at `src/index.ts` instead of `src/tools/index.ts` → `check.sh` catches it.
16. `brosai update` overwrote `cli.ts` → `updateTarget()` uses `execPath`, refuses node/bun.
17. Web approver: auto-approve read-only/allowlisted, monotonic ids.
18. Web: one turn at a time (`busy`); cancel denies pending approvals.
19. `doctor` 2.5 s dangling timer → `Promise.race` + `clearTimeout`.
20. Context window default 32k → `guessContextWindow` (flag/env still win).
21. Telegram bot said "busy" to a fast follow-up → set `running = null` before sending the final reply.

## Rules that must not regress

- Tool code lives in `src/tools/index.ts` + `src/tools/fast.ts`. Never put a copy at `src/index.ts`.
- Never pass model/user text as the replacement argument of `String.replace`.
- Every `tool_call` must receive a `tool` message, even when cancelled.
- Shell commands go through `runShell` (stdin ignored, `killTree`, `ctx.signal`). No `execFile("bash","-lc")`.
- `selfUpdate` may only replace a compiled binary, never `process.argv[1]`, node or bun.
- Web mode: one turn at a time; abort must settle pending approvals; approval ids never repeat.
- Always `clearTimeout` the losing timer of a `Promise.race`.

## Known deferred (not fixed here)

Web UI auth/CSRF, approval for `/api/mcp/add`, release checksums, macOS release asset.
