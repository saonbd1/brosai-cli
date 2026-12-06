---
name: connect-accounts
description: Connect external accounts (GitHub, Slack, etc.) to BrosAI via MCP servers — use when the user asks to add, login to, or connect an account/service.
---

# Connect accounts via MCP

BrosAI reaches external services through MCP servers. When the user asks to
"connect my GitHub", "add my account", "login to X", etc., do NOT just explain —
actually wire it up with the `mcp_add` tool (it asks the user for approval).

## GitHub

**First check `gh auth status`** — if the `gh` CLI is installed and
authenticated, GitHub is already connected: use `gh`/`git` directly and do
NOT add an MCP server. Never run `gh auth login` (interactive — it hangs).

Only if `gh` is missing or unauthenticated, use the official remote MCP
server `https://api.githubcopilot.com/mcp/` with a Personal Access Token:

1. Ask the user for a PAT if they haven't provided one. They create it at
  https://github.com/settings/tokens — a classic token with `repo` scope, or a
  fine-grained token with access to the repos they want.
2. Call `mcp_add` with:
   - name: `github`
   - transport: `http`
   - url: `https://api.githubcopilot.com/mcp/`
   - headers: `{"Authorization": "Bearer <PAT>"}`
3. After approval, call `mcp_activate` with `github` if its tools don't appear,
   then use the `mcp__github__*` tools.

## Generic remote MCP (http)

For any service with an HTTP MCP endpoint:
`mcp_add` name=<service>, transport=`http`, url=<endpoint>, headers=<auth headers JSON>.

## Generic local MCP (stdio)

For npm-based servers: `mcp_add` name=<service>, transport=`stdio`,
command=`npx`, args=`["-y", "<package>"]`, env=`{...}` if needed.
Check https://github.com/modelcontextprotocol/servers for known packages.

## Rules

- Never invent endpoints — if you don't know a service's MCP URL, say so and
  point the user to the MCP drawer in the web dashboard (headset icon) or
  `brosai mcp add` on the CLI.
- Tokens go in the `headers`/`env` fields of `mcp_add` — they are stored in
  `~/.brosai/config.json` on the host, never in the repo.
- If the user asks "how do I", explain the steps AND offer to do it once they
  provide credentials.
