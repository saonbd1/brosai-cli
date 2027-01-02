# Changelog

All notable changes to BrosAi prebuilt binaries (`brosai.exe` / `brosai-linux`).
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); tags match `vX.Y.Z`.

## [v0.6.87] — 2027-01-02

### Added

- feat: per-workspace skill selection in the dashboard chatbox


## [v0.6.86] — 2027-01-02

### Added

- feat: dashboard video-generation page redesign

### Fixed

- fix: refuse known-doomed shell commands up front with the fix in the hint


## [v0.6.85] — 2027-01-02

### Added

- feat: reasoning effort picker and dashboard UI polish


## [v0.6.84] — 2027-01-02

### Added

- feat: H3 video over HTTP (base URL + API key)


## [v0.6.83] — 2027-01-02

### Added

- feat: MiniMax H3 video generation page on the web dashboard


## [v0.6.82] — 2027-01-01

### Added

- feat: chatbox model picker — load available models, popover, search, provider-manage link


## [v0.6.81] — 2027-01-01

### Fixed

- fix: persist provider model lists in dashboard dropdowns

### Changed

- feat(animate_motion): add ticking_clock template


## [Unreleased]

### Added

- feat(animate_motion): new `ticking_clock` template — pendulum wall clock with a springy stepping second hand, swinging pendulum, flipping escapement, and digital readout (props via `clock`)


## [v0.6.80] — 2027-01-01

### Added

- feat: add animate_motion tool, rework dashboard files browser


## [v0.6.79] — 2027-01-01

### Fixed

- fix(run_command): show a helpful hint when a path in the command does not exist (no such file or directory / cannot find the path or file specified)


## [v0.6.78] — 2027-01-01

### Changed

- chore: ignore samples/ test images
- feat(tools): generate_image via Cloudflare + Pollinations API, watermark-free


## [v0.6.77] — 2026-12-31

### Added

- Add Apache License 2.0

### Fixed

- fix: use glob pattern for node test runner in npm test script

### Changed

- feat(tools): richer glob — path arg, braces/classes, robust gitignore
- fix(test): init a git repo in tool-test workspaces so .gitignore is honored


## [v0.6.76] — 2026-12-31

### Changed

- refactor: split cli.ts and tools/index.ts into focused modules


## [v0.6.75] — 2026-12-30

### Added

- feat: bordered-panel TUI for CLI and cap dashboard sidebar to 5 recent chats


## [v0.6.74] — 2026-12-30

### Added

- feat: CLI chat improvements, 500-step default, per-model context windows


## [v0.6.73] — 2026-12-30

### Changed

- style: polish admin dashboard visuals — removed dead widget code, unified scrollbars, refined sidebar/palette/overlay/file-preview surfaces, mobile side/rail as slide-in drawers


## [v0.6.72] — 2026-12-30

### Added

- feat: design_audit tool — zero-dependency CDP visual auditor


## [v0.6.71] — 2026-12-30

### Fixed

- fix: prevent dashboard script declaration collision


## [v0.6.70] — 2026-12-30

### Added

- feat: add Office previews to web dashboards


## [v0.6.69] — 2026-12-29

### Added

- **Per-user tenant dashboards** (`src/tenantweb.ts`): `brosai public` now also serves full agent dashboards on port+1, authenticated by the public `pb_session` cookie. Each user gets an isolated dir (`~/.brosai-tenants/<id>/`) with jailed workspace, own sessions/skills/config/memory, HTTP-only MCP (stdio rejected, SSRF-validated, `manual` activation default), and tenant quota (`BROS_TENANT_DAILY`/`BROS_TENANT_HOURLY`, defaults 100/30)
- **`brosai backup [out.tar.gz]`**: archives `~/.brosai` (+ `.brosai-tenants`, `.brosai-public`) excluding checkpoints and logs
- **`brosai uninstall [--purge]`**: removes binary + user PATH entry; keeps data unless `--purge` (typed confirmation)
- **REPL ghost text**: dim `write your query…` placeholder after `brosai>` while input is empty
- Session handoff tokens (`/auth/handoff`) for cross-subdomain login; `BROS_TENANT_URL` makes chat host an auth gateway with a redirect interstitial + manual-link fallback
- `BROS_COOKIE_DOMAIN`/`BROS_COOKIE_SECURE` envs for parent-domain session cookies

### Fixed

- Session tokens versioned (`v2.`) — stale host-only cookies can't cause cross-subdomain redirect loops
- Logout `Set-Cookie` now repeats Domain/Secure attrs so domain-scoped cookies actually clear
- Markdown tables render even without trailing pipes; confusable Unicode (non-breaking hyphens, zero-width chars, smart quotes) normalized to ASCII in terminal replies
- OAuth callback cookie now carries Domain/Secure attributes

## [v0.6.68] — 2026-12-29

### Added

- Add manual flag for MCP servers: user approval before activation


## [v0.6.67] — 2026-12-29

### Changed

- Harden shell/keycmd/session edges found in full review


## [v0.6.66] — 2026-12-29

### Added

- Add apiKeyCmd: resolve provider keys from OS keychain/secret stores

### Changed

- docs: dedupe v0.6.65 changelog entry


## [v0.6.66] — 2026-12-29

### Added

- `apiKeyCmd` provider setting: resolve API keys from an external command (OS keychain, `pass`, `op`, `bw`…) instead of storing plaintext in config.json — takes precedence over stored `apiKey`
- `brosai auth <provider> --keychain`: store the key in the OS keychain (libsecret `secret-tool` on Linux, macOS Keychain `security`, or `pass`) and keep only a lookup command in config
- `brosai auth <provider> --cmd "<command>"`: verify and save a custom key-lookup command; `--clear-keycmd` removes it
- Dashboard provider config accepts `apiKeyCmd`


## [v0.6.65] — 2026-12-29

### Fixed

- Checkpoints no longer run `git add -A` when the workspace is `~/.brosai`, the home dir, or a filesystem root — every turn could block for hours on huge state dirs
- Checkpoint git operations now time out after 120s (SIGKILL) instead of hanging forever
- Checkpoint excludes large model/binary artifacts (*.gguf, *.safetensors, *.pt, *.bin, *.onnx, models/, *.db, archives)
- `run_command` refuses repo-wide `git add -A`/`git add .`/`git add --all` unless cwd is the repo root — prevents staging an entire parent repo from a subdirectory


## [v0.6.64] — 2026-12-27

### Added

- feat: render markdown tables in chat


## [v0.6.63] — 2026-12-26

### Fixed

- fix: stop memory git sync blocking the event loop

### Security

- security: block SSRF in web_fetch via private hosts, DNS rebinding and redirects

### Changed

- Restore nav-rail dashboard; keep investigating perf
- Restore classic 3-column dashboard template


## [v0.6.62] — 2026-12-26

### Added

- feat: complete local dashboard with per-turn metrics

### Fixed

- fix: use the complete dashboard template


## [v0.6.61] — 2026-12-26

### Changed

- Treat empty-string provider settings as unset


## [v0.6.60] — 2026-12-26

### Fixed

- Fix setup wizard for hosted endpoint providers
- Fix install.ps1 parse error: replace em-dashes with ASCII


## [v0.6.59] — 2026-12-26

### Added

- Add right session panel; chat column narrows to ~60%


## [v0.6.58] — 2026-12-26

### Changed

- Default dashboard workspace to ~/.brosai, persist manual choice


## [v0.6.57] — 2026-12-26

### Changed

- Restore nav-rail dashboard template from v0.6.53


## [v0.6.56] — 2026-12-26

### Changed

- Slim collapse strip for session rail + narrower rail


## [v0.6.55] — 2026-12-26

### Changed

- Widen dashboard sidebar to 300px, roomier chat list rows


## [v0.6.54] — 2026-12-25

### Changed

- Revert dashboard to pre-nav-rail 3-column layout


## [v0.6.53] — 2026-12-25

### Added

- Add npm test and check scripts

### Changed

- Verify sha256 checksums on update and install
- Harden web API: CSRF origin checks, atomic quota consume, trusted MCP readOnlyHint


## [v0.6.52] — 2026-12-25

### Fixed

- Fix IPv6 bypass in BYOK SSRF check


## [v0.6.51] — 2026-12-25

### Security

- Security hardening: session traversal, symlink escape, SSRF, host auth


## [v0.6.50] — 2026-12-24

### Added

- Add kaggle-qwen3 provider + Kaggle serve guide


## [v0.6.49] — 2026-12-24

### Added

- Add colab-gptoss provider def + Colab serve guide
- Add ShareGPT converter and Kaggle QLoRA training notebook

### Changed

- Context-window auto-detection + fine-tuning dataset exporter


## [v0.6.48] — 2026-12-24

### Fixed

- Fix fmtSize name collision breaking Node ESM startup


## [v0.6.47] — 2026-12-24

### Changed

- Tune up CLI mode: status line, tool timing, new commands, markdown polish


## [v0.6.46] — 2026-12-24

### Changed

- Improve parallel tool execution
- Bump dashboard body text size
- Files page: show only media and documents


## [v0.6.45] — 2026-12-24

### Added

- Add Files page: workspace browser with image/doc preview

### Changed

- Render workspace images/files in chat; prompt model to embed them


## [v0.6.44] — 2026-12-24

### Changed

- Dedicated MCP management page in dashboard
- Bump dashboard body text size and contrast


## [v0.6.43] — 2026-12-24

### Added

- Add mcp_deactivate tool + mcp-servers skill

### Changed

- UTF-8/encoding hardening
- Reply in the user's language


## [v0.6.42] — 2026-12-24

### Fixed

- Fix question-box input wiped by 1s approval poll

### Changed

- Simplify MCP add form: single paste-config box


## [v0.6.41] — 2026-12-24

### Changed

- Inject current date/time into system prompt
- run_command: auto-retry Unix syntax via Git Bash on Windows


## [v0.6.40] — 2026-12-24

### Changed

- web_search: Scrapebox + SearXNG backends in provider chain
- Tool audit: platform-aware shell docs + weekly usage report


## [v0.6.39] — 2026-12-24

### Changed

- web_search: Brave API primary, DDG scrape + Wikipedia fallbacks


## [v0.6.38] — 2026-12-24

### Changed

- Deferred tools: one-liner purposes + keyword pre-activation


## [v0.6.37] — 2026-12-24

### Changed

- Tool-call monitoring: per-tool duration/error stats + dashboard panel
- Report prompt-cache hits on OpenAI-compatible providers
- Deferred tool loading: load_tools meta-tool + grouped schemas
- release.sh: verify embedded modules parse before building


## [v0.6.36] — 2026-12-24

### Changed

- fix(widget): repair truncated template + syntax errors from 609b3c9
- Improve chat widget: minimized state + mobile responsiveness
- web: no-store cache header on dashboard page
- release.sh: auto-generate CHANGELOG section from commit subjects


## [v0.6.35] — 2026-12-23

### Added
- **Web turns re-attach after refresh**: every turn's SSE frames are buffered server-side (cap 4000) and fanned out to watchers; `GET /api/turn/stream` replays missed frames on attach. The dashboard subscribes on load and renders the in-flight turn up to its user-message boundary — refreshing mid-task no longer looks frozen, and turns started elsewhere (Telegram, another tab) appear live.
- **Memory git-sync**: `memory.gitRemote` in config (or `BROS_MEMORY_GIT` env) turns `~/.brosai/memory` into a synced git working copy — secret-scan → commit → `pull --rebase` → `push` on startup, every 5 min, and ~15 s after memory writes. First run clones the remote or baseline-merges existing memories; secret-looking files block sync entirely.
- **Connections board**: new dashboard drawer (plug icon) consolidating session/auth method, all configured providers with active markers and per-provider Configure shortcuts, and an MCP server summary with inline Enable/Disable/Remove. `/api/state` now reports the auth method (`local`/`google`/`token`).
- **Richer question cards**: pending agent questions render as proper cards — highlighted question box, vertical numbered option buttons, free-text answer field, Send/Skip.

### Fixed
- **Public chat sees shared memory**: `brosai public` previously bypassed the memory pipeline entirely, so agents couldn't answer questions about the product itself. Shared-scope memory facts are now injected fresh into every public-chat system prompt (no restart needed), with an explicit rule allowing official project links — fixes refusals like "how do I install brosai?".

## [v0.6.34] — 2026-12-23

### Added
- **MCP server disable/enable toggle**: configured MCP servers can now be disconnected without deleting their config — a disabled server never spawns, contributes no tool schemas to prompts, and reconnects on re-enable. Dashboard MCP drawer gets a Disable/Enable button per server (`POST /api/mcp/toggle`); disabled rows render dimmed and `mcp_list` marks them.

### Fixed
- Embedded HTML pages (`public`, `dashboard`, legal): `*.html` is now `eol=lf` in `.gitattributes`. Template-literal embedding normalizes CRLF to LF, so HTML sources checked out as CRLF on Windows broke the `public.ts`/`public.html` sync test and the `send()` extraction check. Regenerated `dashboard.ts`/`legal.ts`.

## [v0.6.33] — 2026-12-11

### Added
- **Persistent memory**: a shared store (`~/.brosai/memory/shared/`) read by every agent — CLI, web, Telegram and sub-agents — plus a per-user store (`~/.brosai/memory/users/<user>/`, user = `BROS_USER` / config `memory.user` / `owner`). New `memory` tool (view/write/append/replace/delete) confined to those folders, secret-like content refused, 8 KB/file and 50 files/scope caps. Memory is injected into the system prompt each turn (inline when small, as an index when large). `/memory` REPL command; disable with `BROS_MEMORY=off` or `"memory": {"enabled": false}`.

### Fixed
- Public chat (`brosai public`): clicking **Send** did nothing — the click event was passed to `send()` as the message text and threw (Enter still worked). The embedded page (`src/public.ts`) is regenerated, which also ships the pending greeting text change; a new test keeps `public.ts` in sync with `public.html`.

## [v0.6.32] — 2026-12-11

### Security
- Read-only auto-approval no longer approves commands whose arguments use quotes, globs, brace expansion or `~` (e.g. `cat ~/.bros*/c*`, `cat .e''nv`, `cat .en?`), which the shell could expand into secret paths. Process environment (`/proc/…`) and credential stores (`.git-credentials`, `.netrc`, `.npmrc`, `.pypirc`, `~/.config/gh`, `.docker`, `.kube`, `.gnupg`, `*.pem`, `*.key`) now always need approval.

### Fixed
- `tail -f` / `--follow` is no longer auto-approved (it never exits and hung the turn).
- Release tagging: `release.sh` accepts `0.6.32` or `v0.6.32` and always tags exactly one `v` (v0.6.31 was published as `vv0.6.31`); `VERSION` no longer carries a `v` prefix; update checks tolerate `v`/`vv` tags instead of silently ignoring the major version. The source zip is now built after the version-bump commit, so it carries the new version.
- `fixes.test.ts` updated for the v0.6.30 "turns survive disconnects" behaviour: a dropped client keeps the approval pending; `POST /api/stop` denies it.

## [v0.6.31] — 2026-12-10

### Added
- **Embeddable support widget for `brosai public`**: `GET /widget.js` serves a dependency-free chat bubble (shadow DOM, ~6 KB) that drops onto any website with one `<script>` tag. `POST /api/widget/ask` answers anonymously — chat-only, CORS-enabled, per-IP quotas (`BROS_WIDGET_DAILY`/`BROS_WIDGET_HOURLY`, defaults 30/day + 8/hr per site), optional Cloudflare Turnstile (`BROS_TURNSTILE_SECRET` + `data-sitekey`), customizable global prompt (`BROS_WIDGET_PROMPT`). Conversation history stays in the visitor's browser — nothing is stored server-side.
- **Per-site widget profiles**: `data-site="<key>"` on the script tag selects a persona from `$BROS_DIR/widget-sites.json` — each site gets its own title, greeting, system prompt, and quota overrides. `GET /api/widget/config?site=` serves the client-facing fields; prompts are resolved server-side only. Edits to the JSON apply instantly, no restart.
- `skills/brosai-widget` — agent skill documenting widget embedding, site-profile format, prompt-writing patterns, and deploy steps.

## [v0.6.30] — 2026-12-10

### Added
- **Admin Google sign-in for `brosai web`**: set `BROS_ADMIN_EMAILS` (comma-separated whitelist) plus `BROS_GOOGLE_CLIENT_ID`/`BROS_GOOGLE_CLIENT_SECRET` and non-localhost visitors get a Google sign-in page restricted to those emails; sessions are HMAC cookies (30 days), token auth (`?token=`/`x-bros-token`) still works, `/api/logout` and a sidebar sign-out button included. Localhost stays open as before.
- **Incremental session persistence**: the session file is now saved during the turn (at most every 3 s, always ending on a complete exchange) and the user prompt is persisted before the turn starts — a crash, closed terminal, or dropped connection loses at most the last tool step instead of the whole turn. `--continue`/`--resume` picks up from the last completed step.
- **Web turns survive disconnects**: closing the browser/tab or losing the SSE stream no longer aborts the agent — the turn finishes server-side and progress is already saved. The Stop button now calls a real `POST /api/stop` endpoint. Pending approvals/questions auto-expire after 5 minutes (Telegram parity) so an abandoned turn cannot hang forever.
- **Dashboard session titles**: new sessions derive a title from the first user message (persisted in the session index, survives compaction) instead of timestamp+random labels.
- **Dashboard workspace switcher**: click the workspace path in the sidebar to change the agent's cwd — file tools, commands, checkpoints, skills, and context files all follow.
- Dashboard polish: single Compact button (right rail), collapsible activity feed (5 entries + "Show all"), approval/question stack keeps full height above the composer on long chats.

### Fixed
- **Partial-turn recovery**: a provider failure mid-turn now saves the partial assistant message (with synthetic "did not run" tool results) instead of discarding the turn — resume continues from the last good step and the error still surfaces to the caller.
- Admin OAuth login: session cookie is now set via a same-origin fetch exchange (one-time token) instead of the cross-site Google redirect — fixes browsers that dropped the cookie and dumped users back at the login page; callback also emits cookies as separate `Set-Cookie` headers.
- Public chat landing page: auth overlay no longer covers the hero on load; greeting bubble is centered and the composer sits directly under it on the empty state.
- Security/parser test coverage for allowlist rules and provider SSE parsing (tool-call reassembly, split usage events, truncated-stream warnings, retries).

## [v0.6.29] — 2026-12-09

### Added
- `brosai public` — multi-user public chat server: register/login, chat-only free tier with per-user rate limits (`BROS_PUBLIC_DAILY`/`BROS_PUBLIC_HOURLY`), in-memory-only conversation history (never written to disk), account deletion endpoint. Built for hosted public demos; NOT the agent — no tools, no file access.
- Google Sign-In for `brosai public` (`BROS_GOOGLE_CLIENT_ID`/`BROS_GOOGLE_CLIENT_SECRET`/`BROS_PUBLIC_URL`): OAuth authorization-code flow with CSRF state, accounts keyed by Google `sub`; password auth remains as fallback.
- BYOK (bring-your-own-key) tier for `brosai public`: users save their own provider API key in a settings modal — AES-256-GCM encrypted at rest, decrypted in memory only per request, write-only via the API. Chat then runs on their provider/model (OpenAI-compatible providers, Anthropic, custom endpoints) instead of the instance's free model. Smoke-checks the key against `/models` on save. Chat stays tool-free for everyone.
- Public landing page: hero + always-visible chat box; sending while logged out redirects to `/login` and auto-sends the pending message after auth.
- Hosted privacy policy (`/privacy`) and terms of service (`/terms`) pages for `brosai public`, linked from the chat footer.
- Trusted security mode: `BROSAI_SECURITY=trusted` or `"security": {"mode":"trusted"}` in config.json auto-approves all commands across CLI, web, and Telegram. Default stays `standard` (approval prompts, allowlists, read-only heuristics). Run-log redaction and web auth are unaffected.

### Fixed
- Telegram mode (and every provider/model switch in CLI and web) now sets the context window from the model instead of staying at 32,768; an explicit `--context-window` / `BROSAI_CONTEXT_WINDOW` still wins.
- A corrupt `config.json` no longer wipes saved API keys: `readConfig` raises a clear error and keeps `config.json.corrupt`; usage stats and the update check skip a damaged file.
- `grep` output paths are identical with and without ripgrep (no `./` prefix), and an invalid regex is reported as an error when ripgrep is installed.

## [v0.6.28] — 2026-12-08

### Added
- `ask_question` tool: the agent can ask the user a blocking question mid-turn — rendered as a card with option buttons in the web dashboard, a numbered prompt in interactive CLI, and an instant "proceed with best judgment" fallback when no user is available (headless, sub-agents). Questions and answers are recorded in run logs; stream abort resolves pending questions as skipped.
- Per-step performance stats: each model call is timed and rolling per-provider stats (avg step time, last step time, tokens/sec) are shown in the status line — e.g. `· step 12 · ~85s/step · last 92s/4.2t/s ·` — and status events now render live in the web dashboard's thinking indicator, so slow-but-working is distinguishable from stuck.
- Run-log retention: logs older than 30 days (`BROSAI_LOG_RETENTION_DAYS`) are pruned, then oldest-first until `~/.brosai/logs` is under 200 MB (`BROSAI_LOG_MAX_MB`); `0` disables either policy. The 20 newest logs and the current one are always kept, a session log above 25 MB is rotated aside, and housekeeping runs at most once per process and once per 6 hours.
- `skills/brosai-fix-playbook`: `check.sh` verifies every fix is present, `run-tests.sh` runs all suites, `reference.md` documents each problem with before/after code.

### Security
- `web_fetch` no longer forwards private or credential-bearing URLs to the third-party reader proxy (`r.jina.ai`): localhost/private/link-local addresses, single-label and `.local`/`.internal`/`.lan`-style hosts, URLs with embedded credentials, and URLs with token-like query or fragment parameters (`token`, `api_key`, `code`, `X-Amz-*`, ...) are fetched directly or not at all. The fragment is stripped before anything is sent. The "thin content" retry now applies to HTML pages only, so short JSON/text replies no longer trigger a second, third-party request. Set `BROSAI_NO_READER_PROXY=1` to disable the proxy entirely.
- Run logs redact credentials before they are written (API keys, GitHub/Slack/Telegram/AWS/Google tokens, JWTs, Bearer/Basic headers, URL credentials, private keys, `password=`/`secret=`/`token=` style assignments) and are created with mode `0600`.

### Fixed
- The workspace file list is dropped at the start of every turn (and its safety-net TTL is 15 s, down from 60 s), so files created outside the agent — in an editor, by git, by another process — are visible to `glob`/`grep` on the next turn instead of up to a minute later.
- OpenAI-compatible streams that close without a proper end signal (`[DONE]`/`finish_reason`) now surface a `⚠ provider closed the stream before finishing` warning instead of silently truncating the reply — previously common with flaky free-tier providers like OpenRouter `:free` models.

## [v0.6.27] — 2026-12-06

### Added
- Web dashboard: configure providers from the UI — new "Provider settings" drawer (model pill / palette command) edits name, base URL, API key, and model for `custom`, `colibri`, and `vision` providers, with a "Fetch models" helper that queries the endpoint's `/models` (and Ollama's `/api/tags`)
- New `colibri` provider slot for remote colibri/llama.cpp servers and a `vision` provider slot for image-capable endpoints (OpenAI-compatible, key optional, configured via settings)
- New `generate_image` tool: text-to-image via Pollinations (free, no API key), saves into the workspace
- Mobile-responsive dashboard redesign: sessions sidebar and session rail become slide-over sheets on narrow screens, Ctrl+K command palette with chat search, session titles, skill upload, context-usage bar
- `POST /api/provider/configure` and `/api/provider/models` endpoints

### Fixed
- Web auth magic link (`?token=`) now always refreshes the session cookie — a stale cookie previously blocked re-login on other devices

## [v0.6.26] — 2026-12-06

### Added
- Lazy MCP tool loading: servers with more than 12 tools no longer send their full schema list on every request. The model uses `mcp_list` to see servers and `mcp_activate <name>` to expose a server's tools as `mcp__<server>__<tool>` for the rest of the session — large integrations (e.g. Telegram's ~180 tools) now cost a few hundred tokens per step instead of tens of thousands
- `mcp_list` now reports per-server tool counts and activation state; `mcp_add` notes when activation is needed

## [v0.6.25] — 2026-12-06

### Fixed
- Runaway mid-turn compaction that burned tokens on large-context models: `guessContextWindow` fell back to 32K for `qwen-3.8-27b` (real 64K), `gpt-oss-120b` (real 128K), and OpenRouter nemotron/gemma models (256K–1M), so history crossed the 80% budget early and every step paid for a summarize call plus a cache-busting history rewrite
- "compacting context" status now only appears when history is actually over budget (previously printed every step)
- Mid-turn compaction runs at most once per turn — a tail-dominated history can't be shrunk by re-summarizing

### Added
- Per-provider `contextWindow` setting in `~/.brosai/config.json` overrides the built-in window guess (flag `--context-window` / `BROSAI_CONTEXT_WINDOW` still take precedence)

## [v0.6.24] — 2026-12-05

### Fixed
- Provider requests can no longer hang forever: each attempt times out after 120s waiting for response headers, and streams abort after 180s without data — a dead or blackholed endpoint now surfaces an error instead of an endless "thinking" state

## [v0.6.23] — 2026-12-05

### Fixed
- `brosai update` download no longer dies on slow connections: the 5-minute total cap is replaced by a 60s stall timeout, with up to 4 resume attempts using HTTP Range — the ~110 MB binary now survives links under ~400 KB/s

## [v0.6.22] — 2026-12-05

### Fixed
- `mcp_add` now reports real failures: `sync()` returns per-server connect errors and a server that exits at startup (e.g. missing env vars) returns `ok:false` with the stderr reason instead of a misleading "connected — 0 tools" success that led the model to hallucinate tool calls

## [v0.6.21] — 2026-12-05

### Added
- `web_fetch` browser-like headers (UA, `sec-fetch-*`, accept headers) to reduce bot-blocking
- `web_fetch` reader-proxy fallback: on 403/405/429/503, Cloudflare challenge pages, and suspiciously-thin content it retries via `r.jina.ai`, returning clean markdown text
- `web_fetch` HTML→text extraction shared for direct and proxied responses; 5-minute result cache retained
- `web_search` results cached for 5 minutes

### Changed
- `web_search` uses DuckDuckGo as the primary provider (replacing the unreliable Bing HTML scraper): POSTs to `html.duckduckgo.com/html/` for clean result blocks and direct URLs, falls back to the `lite.duckduckgo.com` parser, and detects anomaly/captcha pages
- Checkpoint shadow-repos now exclude the BrosAI state dir when it lives inside the workspace — prevents recursive self-tracking and disk blowups

## [v0.6.20] — 2026-12-05

### Changed
- `brosai update` is now self-applying on Windows: downloads with a live progress line (version, size, target), then a detached helper waits for brosai to exit, swaps the binary (retrying ~90s if another instance holds it), and relaunches the new shell in the same directory — args after `update` are forwarded. Linux replaces atomically and respawns detached. Outcome logged to `<exe>.update.log`

## [v0.6.19] — 2026-12-05

### Added
- Extended per-run logs: every agent turn appends JSONL to `~/.brosai/logs/<session>.log.jsonl` — prompt, status updates, each tool call with args and ok/fail result, approval decisions, token usage, compaction, sub-agents, and the final reply (test: `test/infra.test.ts`)
- Live agent status: `AgentEvents.onStatus` reports each step and compaction; the web dashboard shows a pulsing status chip (`step N`, `compacting context`, `running <tool>`) and the "Thinking…" bubble becomes "(working…)" once tools start; the REPL prints dim step markers and JSON mode emits `status` events

## [v0.6.18] — 2026-12-05

### Added
- MCP servers connect in parallel at startup (`Promise.allSettled`) — startup ≈ slowest server, one failure doesn't block the rest; bridged tools stay in config order so the prompt prefix survives MCP changes
- `mcp_add`/`mcp_remove` now hot-sync only the changed server's connection instead of reconnecting everything
- Optional `fastModel` per provider (`providers.<id>.settings.fastModel` or `BROSAI_FAST_MODEL`) used for compaction summaries and read-only sub-agents, with fallback to the main model; cost uses the model actually used
- `web_fetch` caches stripped page text for 5 minutes (≤200 KB entries, 100 max)
- Workspace file lists (`glob`/`grep`/`list_dir`) cached for 60s, invalidated by writes, edits, patches, moves, commands, and MCP calls
- Dashboard approvals stream over SSE (`/api/approvals/stream`) instead of 1s polling
- Session files saved as compact JSON with a `sessions-index.json` for fast listing

### Fixed
- Mid-turn compaction now works on a long first turn (split allowed at any non-tool boundary), no longer loses messages appended after a mid-turn splice, and the 0.8 context budget factor is applied once instead of twice (test: `test/compact-history.test.ts`)
- `fetchWithRetry` backoff waits (including the up-to-2min rate-limit wait) now stop when the abort signal fires

### Changed
- `cli.ts` turn logic unified into `runRuntimeTurn` — REPL, web, and Telegram share one implementation
- `SYSTEM_PROMPT` hints the model to batch independent reads/searches in one reply
- Usage accounting centralized in the runtime (event handlers no longer double-count tokens)

## [v0.6.17] — 2026-12-05

### Added
- `web_search` and `load_skill` run in the parallel read-only batch; parallel calls capped at 5 per batch, results kept in call order (test: `test/parallel-tools.test.ts`)

### Changed
- Tool-output pruning is now batched: fires only when estimated tokens pass ~60% of the context window, then stubs all eligible outputs (>15 messages back) in one pass — history stays byte-identical below the threshold so prompt caches keep hitting (test: `test/compact-prune.test.ts`)

## [v0.6.16] — 2026-12-05

### Added
- Anthropic prompt caching: `cache_control` breakpoints on system prompt, tools, and last message — each agent step reuses the previous cached prefix (~90% cheaper input, faster TTFT). Cache read/write tokens tracked and priced in `/cost` (reads ~0.1×, writes ~1.25× input rate)
- OpenAI `prompt_cache_key` for better prefix-cache routing
- `load_skill` added to parallel-safe read-only tools

## [v0.6.15] — 2026-12-05

### Added
- `load_skill` tool: skills now load on demand — the system prompt carries only a name+description index (~30 tokens/skill vs full bodies), and the agent fetches `SKILL.md` or any file inside the skill dir when a task matches. Read-only, works in plan mode; loaded bodies age out via tool-output pruning. Project skills shadow global ones.

### Fixed
- Context-file headers no longer leak absolute Windows paths (`AGENTS.md`, `rules/*.md` show relative/basenames)

## [v0.6.14] — 2026-12-05

### Fixed
- `edit_file` fallback matchers: strips `N\t` line-number gutters copied from `read_file` output, tolerates trailing-whitespace/indentation differences; total misses now return the closest matching region with line numbers
- `apply_patch` preserves CRLF line endings — patches on Windows files no longer fail on every hunk
- `read_file`/`list_dir`/`move_file`/`edit_file` suggest similar filenames on bad paths
- `run_command` appends targeted hints (command not found, not a git repo, permission denied)
- Tool descriptions steer the model to read files before editing

## [v0.6.13] — 2026-12-05

### Added
- `skills/brosai-fix-playbook` — regression checklist skill (`check.sh` verifies all 21 fixes)

### Fixed
- **429 resilience**: rate limits retry up to 2 minutes honoring `retry-after` (was ~7s), so Cerebras TPM windows self-heal mid-task
- ~50% fewer tokens/request on tool-heavy sessions: old tool outputs stubbed after 15 messages, 15k char output cap (head+tail), smaller compaction input
- `edit_file`: no more `$&`/`$1`/`$'` corruption (`String.replace` → slice-splice); CRLF-aware matching
- Workspace sandbox blocks symlink escapes (realpath check)
- Writes preserve `+x` permission bits via `writeAtomic`
- `read_file` streams line ranges, rejects binaries, hints `offset=` paging
- `run_command` uses `runShell`: abort signal, process-group kill, closed stdin, timeout clamp
- `web_fetch` caps bodies at 2MB; `grep` is ripgrep-backed (+`ignore_case`/`context`/`files_only`); `glob` respects `.gitignore`
- Telegram bot goes idle before replying; `brosai update` refuses macOS (no prebuilt binary)
- Dead `src/index.ts` removed — community perf patch now lives in the real `tools/index.ts`

### Changed
- Trimmed tool descriptions (fewer schema tokens per request)
- `release.sh` pins Linux build target; `.gitattributes` enforces LF endings

## [v0.6.12] — 2026-12-05

### Added
- Mid-turn context compaction (was turn-start only)
- Dashboard: manual todo add/toggle, `POST /api/approve-all` for unattended web sessions

### Fixed
- Web: 30-day auth cookie, localhost auth bypass, SIGINT shutdown, stuck thinking bubble

## [v0.6.11] — 2026-11-20

### Fixed
- Self-update targets `execPath` (works inside compiled binaries)
- Ported safe fixes from community patch

## [v0.6.10] — 2026-11-20

### Fixed
- Web auth skipped for localhost, kept for public hostnames

## [v0.6.9] — 2026-11-20

### Fixed
- Self-update path inside compiled binaries

## [v0.6.8] — 2026-11-20

### Added
- `web_search` tool + deep-research skill
- Dashboard Ctrl+K command palette

## [v0.6.7] — 2026-11-20

### Added
- Agent-managed MCP servers (`mcp_list`/`mcp_add`/`mcp_remove`, hot-reload)
- `/context` and `/compact` REPL commands

## [v0.6.6] — 2026-11-20

### Fixed
- Web dashboard SSE heartbeat for proxy compatibility

## [v0.6.5] — 2026-11-18

### Added
- `BROS_WEB_TOKEN` auth for `brosai web` + starter skills

## [v0.6.4] — 2026-11-18

### Added
- Skills management: CLI, web API, dashboard upload

## [v0.6.3] — 2026-11-18

### Changed
- Web dashboard theme and branding polish

## [v0.6.2] — 2026-11-18

### Added
- Session history rendering in web dashboard
- `brosai doctor` diagnostics command

### Fixed
- Thinking indicator while agent works

## [v0.6.1] — 2026-11-18

### Added
- `brosai web` auto-opens dashboard in browser

## [v0.6.0] — 2026-11-18

### Added
- `brosai web` localhost chat UI: SSE streaming, provider picker, plan/act toggle, MCP manager
- `release.sh` one-command release with source zip

### Fixed
- Agent turn aborts when web client disconnects
- Failed update checks no longer cached for 24h

## [v0.5.0] — 2026-11-17

### Added
- `brosai web` — localhost chat UI
- Self-update: `brosai update` + daily release check
- Telegram bot integration (chat, approvals via buttons)
- `auth.ts`/`runtime.ts`/`services.ts` module split

## [v0.4.0] — 2026-11-16

### Added
- MCP Streamable HTTP transport + install scripts
- `spawn_agent` subagent tool

## [v0.3.0] — 2026-11-16

### Added
- Image input support (vision models)
- Interactive `/provider` and `/model` pickers; per-provider display names (Colibri)

### Fixed
- Double-typed input at approval prompts

## [v0.2.0] — 2026-11-16

### Added
- First-run setup wizard
- Assistant output rendered as terminal markdown
- `connect_service` tool + `brosai auth github` device-flow OAuth
- `apply_patch` tool; MCP `--env` support
- Project instructions/skills loaded into system prompt
- MCP client (stdio) + `brosai mcp` commands
- Context compaction; REPL `/status` `/sessions` tab completion
- Tools: `list_dir`, `move_file`, `web_fetch`, `todo_write`
- Ollama provider + `brosai models` CLI
- Git shadow-repo checkpoints with undo; plan mode; command approval UX (read-only auto-approve, allowlist, approve-all)
- Session-scoped approval state; token/cost tracking; `/diff` command

## [v0.1.0] — 2026-11-16

### Added
- Initial release: agent loop with read/write/edit/run/glob/grep tools
- Providers: Anthropic, OpenAI, OpenRouter, Vercel AI Gateway, DeepSeek, Cerebras, Groq, Ollama, custom OpenAI-compatible
- Sessions with `--continue`/`--resume`; workspace sandbox; streaming output

[Unreleased]: https://github.com/saonbd1/brosai-cli/compare/v0.6.17...HEAD
[v0.6.17]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.17
[v0.6.16]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.16
[v0.6.15]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.15
[v0.6.14]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.14
[v0.6.13]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.13
[v0.6.12]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.12
[v0.6.11]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.11
[v0.6.10]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.10
[v0.6.9]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.9
[v0.6.8]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.8
[v0.6.7]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.7
[v0.6.6]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.6
[v0.6.5]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.5
[v0.6.4]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.4
[v0.6.3]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.3
[v0.6.2]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.2
[v0.6.1]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.1
[v0.6.0]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.6.0
[v0.5.0]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.5.0
[v0.4.0]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.4.0
[v0.3.0]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.3.0
[v0.2.0]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.2.0
[v0.1.0]: https://github.com/saonbd1/brosai-cli/releases/tag/v0.1.0
