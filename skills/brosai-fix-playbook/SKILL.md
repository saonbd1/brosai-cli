---
name: brosai-fix-playbook
description: Verify or re-apply the BrosAi fix set (allowlist injection, edit_file, cancel history, sandbox, fast tools, web busy lock, updater, reader-proxy privacy, file-list cache, log redaction/retention). Use after merges or when editing tools, agent, allow, web, update, runlog.
---

# BrosAi fix playbook

Use after a merge/overwrite, before a release, or when touching `src/tools/*`, `src/agent.ts`, `src/allow.ts`, `src/web.ts`, `src/update.ts`, `src/runtime.ts`, `src/runlog.ts`.

## First, verify (30 seconds)

```
bash skills/brosai-fix-playbook/check.sh       # prints MISS for every absent fix
bash skills/brosai-fix-playbook/run-tests.sh   # needs Node >= 22.18
```

Problem / cause / before / fix code for each item: read `skills/brosai-fix-playbook/reference.md` in the repo (not injected into the prompt; open on demand). Section number = number below.
Install only this short file as a skill: `brosai skills add brosai-fix-playbook skills/brosai-fix-playbook/SKILL.md`.

## Fixes

1. Allowlist injection (`npm test*` ran `npm test; rm -rf ~`) → reject `SHELL_META` in `isAllowlisted`.
2. Allowlist `?` never matched → escape every regex char first, then restore `\*` / `\?`.
3. `edit_file` corrupted `$&`/`$1`, failed on CRLF → `locateEdit` + `slice` splice; never `String.replace` with model text.
4. Ctrl+C left unanswered tool_calls → every call gets a tool message.
5. Edits dropped `+x` → `writeAtomic` keeps the mode.
6. Symlink escape, `..foo` rejected → `isInside` by segments + `realish` realpath check.
7. Read-only list leaked keys / ran programs → trimmed; blocks config paths, `--pre`, `--output`.
8. `install.sh` fetched a Linux binary on macOS → exit with a hint.
9. `glob`/`grep` slow, no dotfiles, `*.ts` matched nothing → `git ls-files`/walk, basename globs.
10. `grep` → ripgrep (`-e pat -- path`) else async JS; rg exit 2 falls back.
11. `read_file` → stream a line range, reject binary, cap line length.
12. `run_command` → `runShell`: stdin closed, process-group kill, abort signal, head+tail, login PATH once.
13. `web_fetch` → `readBodyCapped` (2 MB).
14. Parallel read-only tool calls (`parallelSafe`, `MAX_PARALLEL`), order preserved.
15. Merge mishap: patched file at `src/index.ts` not `src/tools/index.ts` → `check.sh` catches it.
16. `brosai update` overwrote `cli.ts` → `updateTarget()` uses `execPath`, refuses node/bun.
17. Web approver: auto-approve read-only/allowlisted, monotonic ids.
18. Web: one turn at a time (`busy`); cancel denies pending approvals.
19. `doctor` dangling 2.5 s timer → `Promise.race` + `clearTimeout`.
20. Context window default 32k → `guessContextWindow` (flag/env win).
21. Telegram said "busy" to a fast follow-up → `running = null` before the final reply.
22. `web_fetch` leaked private/token URLs to r.jina.ai → `canUseReaderProxy` gate in `fetchViaJina`, HTML-only retry, `BROSAI_NO_READER_PROXY=1`.
23. File list stale up to 60 s after out-of-band edits → `invalidateFileListCache()` at every turn start, TTL 15 s.
24. Run logs kept secrets forever → `redactSecrets` before write, `0600`, rotate >25 MB, `pruneLogs` (30 days / 200 MB; `BROSAI_LOG_RETENTION_DAYS`, `BROSAI_LOG_MAX_MB`).

## Rules that must not regress

- Tool code lives in `src/tools/index.ts` + `fast.ts` + `netguard.ts`. Never copy a tool file to `src/index.ts`.
- Never pass model/user text as the replacement argument of `String.replace`.
- Every `tool_call` gets a `tool` message, even when cancelled.
- Shell commands go through `runShell` (stdin ignored, `killTree`, `ctx.signal`).
- `selfUpdate` only replaces a compiled binary, never `process.argv[1]`, node or bun.
- Web mode: one turn at a time; abort settles pending approvals; approval ids never repeat.
- Always `clearTimeout` the losing timer of a `Promise.race`.
- Any new third-party call must pass `canUseReaderProxy`-style gating: no private hosts, no credentials in URLs.
- Anything written to logs goes through `redactSecrets`.

## Known deferred (not fixed here)

Web UI CSRF on localhost and Host-header-based auth; `/api/file` serves SVG same-origin and checks paths lexically; `/api/mcp/add` runs a command without approval; updater has no checksum; `sessions/*.json` can hold secrets; `generate_image` has no download size cap or overwrite guard.
