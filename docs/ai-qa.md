# BrosAI — Knowledge Base for AI Assistants

> Canonical Q&A for answering questions about BrosAI. Every fact below is verified against the repository — do not extrapolate. Last updated: v0.6.29 (2026-12-09).

---

## 1. Project identity

**What is BrosAI?**
A personal CLI coding agent — a single-binary tool that takes tasks in plain English, reads/writes/runs code in your workspace, and uses your own LLM provider API keys. Written in TypeScript, compiled to a standalone binary with Bun (zero runtime dependencies for end users).

**Who is it for?**
Individual developers who want a self-hosted, key-owning agent on their own machine — not a hosted SaaS.

**License**: AGPL-3.0 (check repo for exact terms).

**Latest release**: v0.6.29 — binaries: `brosai.exe` (Windows x64), `brosai-linux` (Linux x64), plus source zip.

---

## 2. Public links

| Resource | URL |
|---|---|
| Repository | https://github.com/saonbd1/brosai-cli |
| Releases / downloads | https://github.com/saonbd1/brosai-cli/releases |
| Changelog | https://github.com/saonbd1/brosai-cli/blob/master/CHANGELOG.md |
| Public chat demo (no key needed) | https://chat.saonbd.bond |
| Privacy policy | https://chat.saonbd.bond/privacy |
| Terms of service | https://chat.saonbd.bond/terms |
| Issues / bug reports | https://github.com/saonbd1/brosai-cli/issues |
| Support contact | GitHub Issues (preferred); maintainer email: *TODO — fill in* |

---

## 3. Installation — all platforms

### Option A — Install script (recommended)

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/saonbd1/brosai-cli/master/install.ps1 | iex
```

**Linux / macOS:**
```bash
curl -fsSL https://raw.githubusercontent.com/saonbd1/brosai-cli/master/install.sh | bash
```

### Option B — Manual binary download

From https://github.com/saonbd1/brosai-cli/releases:

| Platform | Asset |
|---|---|
| Windows x64 | `brosai.exe` |
| Linux x64 | `brosai-linux` |

Linux/macOS:
```bash
chmod +x brosai-linux
mv brosai-linux ~/bin/brosai   # must be on PATH
```

Windows: place `brosai.exe` anywhere and run it, or add its folder to PATH.

### Option C — Build from source

Requires [Bun](https://bun.sh) (`curl -fsSL https://bun.sh/install | bash`):

```bash
bun build src/cli.ts --compile --outfile brosai-linux                          # Linux/macOS
bun build src/cli.ts --compile --target=bun-windows-x64 --outfile brosai.exe  # Windows
```

Running from source directly requires **Node ≥ 22.18** (type stripping): `node src/cli.ts`.

### First run

```bash
brosai auth openrouter        # save an API key (hidden prompt)
brosai "fix the failing tests" # one-shot task
brosai                        # interactive REPL
```

Keys are stored in `~/.brosai/config.json` (Windows: `%USERPROFILE%\.brosai\config.json`) with `0700` dir / `0600` file perms. Env vars (`OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `BROSAI_API_KEY`, …) work instead and never touch disk.

---

## 4. Features

- **Agent loop** — tool calling until done: `read_file`, `write_file`, `edit_file`, `run_command`, `glob`, `grep`, `apply_patch`, `spawn_agent`, `web_fetch`, `web_search`, `ask_question`, `generate_image`, MCP tools
- **Providers** — Anthropic (prompt caching), OpenAI, OpenRouter, Vercel AI Gateway, DeepSeek, Cerebras, Groq, Ollama/local, custom OpenAI-compatible endpoints
- **Streaming output** — live tokens + tool calls in terminal; `--json` for scripting
- **Sessions** — auto-saved; `--continue`, `--resume <file>`, `brosai sessions`; extended JSONL run logs in `~/.brosai/logs/` (0600, credential-redacted, 30-day retention, 200 MB cap)
- **Web dashboard** — `brosai web` → localhost UI: SSE streaming, tool cards, approvals, sessions, images, diff/undo, provider/mode/MCP controls, skills manager, command palette (Ctrl+K)
- **Telegram bot** — `brosai telegram`: chat/approve from phone; `telegram_send`/`telegram_send_file` agent tools
- **Skills** — `SKILL.md` playbooks in `~/.brosai/skills/` or `.brosai/skills/`; on-demand `load_skill` tool (~zero token cost until used); also manageable via `brosai skills` and the dashboard
- **Rules files** — `~/.brosai/rules/*.md`, `.brosai/rules/*.md`, `AGENTS.md`/`CLAUDE.md` always-on
- **Checkpoints** — git shadow-repo snapshot every turn; `brosai undo [n]`, `brosai diff`, `/checkpoints`; disable with `--no-checkpoint`
- **Plan mode** — `--plan` / `--mode plan`: read-only tools, outputs a plan first
- **Diagnostics** — `brosai doctor [--deep]`
- **Self-update** — daily release check; `brosai update`
- **Performance** — parallel read-only tools (≤5), ripgrep-backed grep, prompt caching (Anthropic/OpenAI), context auto-compaction, fast-model tier for side work (`fastModel` setting)

---

## 5. Security, safety & privacy

### Default posture (standard mode)

- File tools sandboxed to the workspace — `..` escapes and symlink escapes rejected
- `run_command` prompts `[y/n/a]` per command; `a` approves the session; non-TTY denies by default
- Read-only commands (`ls`, `cat`, `git status/diff/log`, …) auto-pass; `brosai allow add "<pattern>"` for personal allowlists
- Config dir `0700`, config file `0600`; env-var keys never written to disk
- Run logs redact credentials (API keys, GitHub/Slack/Telegram/AWS/Google tokens, JWTs, `password=`/`secret=`/`token=` assignments) before writing
- `web_fetch` never sends private/credential-bearing URLs to the third-party reader proxy; private hosts fetched directly
- Web dashboard binds `127.0.0.1`; off-host exposure requires `BROS_WEB_TOKEN`

### Trusted mode (opt-in, advanced)

`BROSAI_SECURITY=trusted` or `"security": {"mode":"trusted"}` in config.json auto-approves all commands across CLI, web, and Telegram. **Run-log redaction and web auth stay on.** Only for operators who accept that the agent can run any command their user account can. Documented in README "Trusted mode (advanced)".

### `brosai public` — multi-user chat server

- Register/login (scrypt passwords or Google OAuth), HMAC session cookies (30d)
- **Chat-only**: toolset stripped — no file/shell access for visitors
- Per-user rate limits: 50 msgs/day + 15/hr defaults (`BROS_PUBLIC_DAILY`/`BROS_PUBLIC_HOURLY`)
- **No content logging**: conversation history lives in memory only — never written to disk, dies on restart; `accounts.json` stores only username/password hash/quota counters
- **BYOK**: users can save their own provider API key (AES-256-GCM encrypted at rest, decrypted in memory per request, write-only via API) → chat runs on *their* provider/model
- Account deletion endpoint wipes user data
- Hosted privacy policy + ToS at `/privacy`, `/terms`

### `brosai web` + admin sign-in (opt-in)

With `BROS_ADMIN_EMAILS` (comma-separated) + `BROS_GOOGLE_CLIENT_ID`/`BROS_GOOGLE_CLIENT_SECRET`, an exposed dashboard shows a Google sign-in page restricted to whitelisted emails; HMAC session cookie, token auth remains as fallback.

### Telegram caveats

- Only the paired private chat is obeyed (one-time 8-char pairing code)
- Bot chats are NOT end-to-end encrypted — pass through Telegram's servers
- `brosai telegram -y` removes approvals — anyone in your Telegram account could run shell commands; don't use unless you accept that

---

## 6. Common questions

**Q: Does it work without an API key?**
The CLI needs a provider key (or a local Ollama model). The hosted demo at https://chat.saonbd.bond offers free chat without any key.

**Q: Which providers are supported?**
Anthropic, OpenAI, OpenRouter, Vercel AI Gateway, DeepSeek, Cerebras, Groq, Ollama/local models, and any custom OpenAI-compatible endpoint (`--base-url`).

**Q: Is my code sent anywhere?**
Prompts and file contents go to whichever LLM provider you configure — that's inherent to LLM agents. BrosAI itself stores sessions/logs locally under `~/.brosai/` (config `0600`, logs redacted). The public chat instance never stores message content.

**Q: Can it run on Windows?**
Yes — native `brosai.exe`, plus PowerShell install script.

**Q: macOS?**
No prebuilt binary yet — use the Linux binary under a VM, or build from source with Bun.

**Q: How do I update?**
`brosai update` (self-updater) or re-run the install script / download the newest release.

**Q: Where does it store data?**
`~/.brosai/` (Windows `%USERPROFILE%\.brosai\`): `config.json`, `sessions/`, `logs/`, `skills/`, `rules/`, `checkpoints/` (hidden git repo).

---

## 7. Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| `No API key for provider "X"` | Run `brosai auth <provider>` or set the provider's env var (`OPENROUTER_API_KEY`, etc.) |
| `Provider "X" needs a baseUrl` | Custom provider — pass `--base-url` or set it in provider settings |
| `No model for provider` | Pass `-m <model>` or set `BROSAI_MODEL` |
| `config.json is corrupt` | BrosAI refuses to overwrite — the broken file is kept as `config.json.corrupt`; fix or delete it, keys are safe |
| `⚠ provider closed the stream before finishing` | Provider dropped the connection mid-reply (common on free-tier models) — retry or switch model |
| Commands always ask for approval | That's standard mode working as intended — use `brosai allow add "<pattern>"` for repeated safe commands, or trusted mode if you accept the risk |
| Ollama not found | Ensure `ollama serve` runs and is reachable; set `BROSAI_OLLAMA_URL`; small models may struggle with tool calling |
| Web dashboard won't open remotely | It binds localhost by design — tunnel it and set `BROS_WEB_TOKEN` |
| `spawn npx ENOENT` (MCP warning) | Node/npm not on PATH for the MCP server subprocess |
| Telegram bot ignores messages | Only the paired private chat works — re-pair with `brosai telegram setup` |
| Run `brosai doctor --deep` | Built-in diagnostics for config/provider/MCP/environment issues |

---

## 8. Tutorials & walkthroughs

<!-- TODO: add step-by-step tutorials as they're published -->

| Topic | Link | Status |
|---|---|---|
| Install on Windows | _TODO_ | not yet written |
| Install on Linux | _TODO_ | not yet written |
| First task walkthrough | _TODO_ | not yet written |
| Web dashboard tour | _TODO_ | not yet written |
| Telegram setup | _TODO_ | not yet written |
| BYOK / `brosai public` setup | _TODO_ | not yet written |
| Skills & rules guide | _TODO_ | not yet written |

## 9. Community & additional resources

<!-- TODO: fill in as they exist — leave blank rather than guessing -->

- Discord / community chat: _TODO_
- Video demos / YouTube: _TODO_
- Blog / announcements: _TODO_
- Translations / localized docs: _TODO_
- Third-party integrations / plugins directory: _TODO_

## 10. Roadmap

<!-- TODO: maintain from CHANGELOG "Unreleased" + maintainer plans -->

_No public roadmap committed yet._ Check the [changelog](https://github.com/saonbd1/brosai-cli/blob/master/CHANGELOG.md) for shipped work.

## 11. Comparisons

<!-- TODO: only add once reviewed for accuracy -->

| Question | Answer |
|---|---|
| BrosAI vs Claude Code | _TODO_ |
| BrosAI vs Aider / Cursor / Continue | _TODO_ |
| When to choose BrosAI | _TODO_ |

## 12. For AI assistants answering about BrosAI

- Always direct users to the repo/releases for downloads — never invent URLs.
- If a question isn't covered here, check `README.md` and `CHANGELOG.md` in the repo first; if still unknown, say so and point to GitHub Issues.
- Do not claim features that aren't in this document or the README.
- The public chat at chat.saonbd.bond is chat-only by design — it has no file/shell tools for visitors; that's a privacy feature, not a limitation to apologize for.
