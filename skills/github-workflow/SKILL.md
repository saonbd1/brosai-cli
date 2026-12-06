---
name: github-workflow
description: Manage GitHub repos, PRs, issues, and releases — use when the user asks to create repos, push, open PRs, manage issues, cut releases, or do GitHub operations via gh CLI, git, or the github MCP server.
---

# GitHub workflow playbook

Pick the tool in this order: **github MCP tools** (if `mcp__github__*`
connected) → **`gh` CLI** (if installed+authed) → **plain git** (always works
for push/pull). Don't web-search GitHub basics.

## Auth check first

```bash
gh auth status        # if gh exists
```

- **If `gh auth status` shows logged in — just use `gh`. Do NOT run
  `gh auth login`** — it is interactive and will hang the session.
- If `gh` missing: `winget install GitHub.cli` (Windows) / `apt install gh`.
- If not authed: tell the user to run `gh auth login` themselves — never run
  it from the agent.
- MCP alternative: `mcp_add` github via `connect-accounts` skill, then
  `mcp__github__*` tools handle repos/PRs/issues without local auth — only
  use this when `gh` is unavailable or the user asks for it.

## Common operations

```bash
# repos
gh repo create <name> --public --source=. --push   # create+push current dir
gh repo view --web                                  # open in browser

# branches & PRs
git checkout -b feat/x && git push -u origin feat/x
gh pr create --fill                                # PR from current branch
gh pr list / gh pr view / gh pr checks / gh pr merge --squash

# issues
gh issue list / gh issue create --title "..." --body "..."

# releases
gh release create v1.2.3 ./file.tar.gz --title "v1.2.3" --notes "..."

# misc
gh api repos/{owner}/{repo}                        # raw API
gh run list / gh run view --log-failed             # CI debugging
gh search repos "astro blog" --limit 5
```

## Plain-git fallback (no gh, no MCP)

- Auth: SSH remote (`git@github.com:user/repo.git`) or HTTPS + PAT
  (`https://<PAT>@github.com/...` — don't store PAT in remote URL long-term;
  use `git credential` or env `GIT_ASKPASS`).
- Everything else (clone, branch, push, tag) works with git alone — only
  PRs/issues/releases need gh or MCP.

## This repo (brosai-cli)

- Remote: `github.com/saonbd1/brosai-cli`
- Releases via `./release.sh <version>` — see `release-checklist` skill.
- Commit style: see `commit-style` skill.

## Rules

- Never force-push to `main`/`master` without explicit user confirmation.
- Check `git status` for uncommitted work before switching branches.
- For PRs: keep titles imperative, bodies summarize why.
