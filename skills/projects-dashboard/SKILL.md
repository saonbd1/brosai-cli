---
name: projects-dashboard
description: Implement the "Projects" view and Artifacts library in the BrosAI web dashboard — workspace-grouped session overview, cross-session todo rollup, per-project token spend, and a browsable library of files the agent produced. Use when adding dashboard views, new /api endpoints, or artifact tracking.
---

# Projects dashboard + artifacts library

Goal: shift the dashboard from chat-centric to project-centric. Everything
below is READ-ONLY aggregation of data BrosAI already stores — no new writes,
no second source of truth, no kanban/assignee/due-date features (Linear does
that better; don't rebuild it).

## Data sources (all exist today)

| Data | Where |
|---|---|
| Session list | `ctl.listSessions()` → `src/session.ts` index (`file, updatedAt, provider, model, cwd, turns`) |
| Full history/todos | `loadSession(file)` in `src/session.ts`; todos live on the live `Session` object only — see gap below |
| Token/cost per turn | run logs `~/.brosai/logs/*.jsonl` — `usage` records per run; `run` records carry `session`, `provider`, `model`, `cwd`, `prompt` |
| Files the agent touched | run logs `tool_call` records (`name`, `args`) + `tool_result` (`ok`) — `write_file`, `edit_file`, `apply_patch`, `run_command` |
| Active turn state | `busy` flag in `src/web.ts` + `getState().context` |

## Gap to close first: persisted todos

`session.todos` is in-memory only. For a cross-session rollup, persist todos
into the session file on save: add `todos?: {content,status}[]` to
`SavedSession` in `src/session.ts`, write it in `saveSession`, read it back in
`loadSession`. The live session object keeps working unchanged.

## Backend endpoints (add in `src/web.ts`, implement in `src/cli.ts` ctl)

All GET, all token-authed like existing routes, all must work while `busy`
(they are reads — do NOT gate them on `busy`; see `/api/session/history`
preview route for the pattern):

1. `GET /api/projects` →
   ```json
   { "projects": [{ "cwd": "...", "sessions": n, "turns": n,
     "lastActivity": "iso", "inputTokens": n, "outputTokens": n,
     "activeSession": "file|null", "todos": { "pending": n, "inProgress": n, "completed": n } }] }
   ```
   Group `listSessions()` by `cwd`; sum usage by parsing each session's
   `.log.jsonl` sibling (match `session` field in `run` records) — cache the
   parse per file mtime, logs can be MBs.

2. `GET /api/project?cwd=<path>` → sessions of one project, newest first,
   each with `{file, updatedAt, provider, model, turns, todos:[{content,status}]}`
   (todos from the persisted session file — see gap above).

3. `GET /api/artifacts` →
   ```json
   { "artifacts": [{ "path": "...", "op": "write|edit|patch", "session": "file",
     "cwd": "...", "ts": "iso", "ok": true }] }
   ```
   Scan `~/.brosai/logs/*.jsonl`, collect `tool_call` records where
   `name ∈ {write_file, edit_file, apply_patch}`, join with the following
   `tool_result` for `ok`, resolve `args.path` against the run's `cwd`.
   Cap at ~500 entries, newest first. Cache by directory mtime.

4. `GET /api/artifacts/file?path=<abs>&cwd=<dir>` → file content for preview.
   MUST reuse the same workspace sandbox rules as `read_file` (resolve +
   `relative()` check inside `src/tools/index.ts`) — never serve arbitrary
   paths. Return `{content, truncated}` with the same size caps as read_file.

## Dashboard changes (`src/dashboard.html` → regen `src/dashboard.ts` via
`node tools/embed-dashboard.mjs`)

- New top-level view toggle next to chats (e.g. a "Projects" tab or a sheet
  opened from the rail). Reuse existing `.drawer`/sheet patterns and CSS vars
  — do not invent new styling.
- Projects list: cwd (basename bold + full path muted), session/turn counts,
  todo pill counts, last-activity relative time. Click → project detail
  (session list; clicking a session calls the existing `openSession(file)`).
- Artifacts: table of path/op/session/time; click → preview pane rendering
  text (reuse the message bubble styles or a simple `<pre>`); images via
  data-URL if under ~1MB.
- Keep `previewFile` semantics: viewing artifacts/projects must NOT switch
  the active chat or block on `busy`.

## Non-goals (explicit)

- No writing todos/issues from the dashboard — agent owns that loop.
- No GitHub issues panel in v1 (github MCP already covers it conversationally;
  revisit if wanted).
- No real-time push — poll `/api/projects` on the same cadence as `getState()`.

## Verify

- `node tools/embed-dashboard.mjs` after editing dashboard.html.
- Manual: start `brosai web`, open Projects view with 2+ sessions across 2
  cwds, confirm grouping/todos/tokens; run a turn that writes a file, confirm
  it appears in Artifacts; try `/api/artifacts/file` with `..` path → 400.
- `bash skills/brosai-fix-playbook/run-tests.sh` stays green.
