---
name: mcp-servers
description: Install, load, unload, and remove MCP servers in BrosAI — use when the user asks to add/connect an MCP server, load or unload a server's tools, list MCP servers, or remove one.
---

# MCP server lifecycle

BrosAI connects to external tools via MCP servers. Tools appear as
`mcp__<server>__<tool>`. Manage them with the `mcp_*` tools — never edit
`config.json` by hand.

## Commands

| Action | Tool | Notes |
|---|---|---|
| List servers | `mcp_list` | shows transport, tool count, activated state |
| Install/connect | `mcp_add` | asks user approval; hot-reloads, no restart |
| Load tools | `mcp_activate` | exposes a lazy server's tools for this session |
| Unload tools | `mcp_deactivate` | hides them again — frees prompt tokens |
| Remove | `mcp_remove` | deletes config + disconnects permanently |

## Install (`mcp_add`)

Two transports — provide exactly one:

**stdio** (local process — most servers):
```
name: "github", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"],
env: {"GITHUB_TOKEN": "..."}   // only if the docs require it
```
Common launchers: `npx -y <pkg>`, `uvx <pkg>`, `node <path>`, `python -m <mod>`.

**HTTP** (remote server):
```
name: "linear", url: "https://mcp.linear.app/mcp",
headers: {"Authorization": "Bearer ..."}
```

Always take `command`/`args`/`env`/`url`/`headers` from the server's official
docs or README — do not invent package names or endpoints. If the user pasted
a config block, translate it field-by-field.

After `mcp_add` succeeds, check the tool count it reports:
- **≤12 tools**: already loaded — call `mcp__<name>__*` directly.
- **>12 tools**: lazy — call `mcp_activate` with the server name first, then
  use its tools.

## Load / unload

- `mcp_activate` loads a lazy server's tool schemas into the prompt for the
  rest of the session and returns the tool list. Use it right before you need
  the server's tools.
- `mcp_deactivate` unloads them again. Use it when a big server (browser,
  database) is done — every loaded schema costs tokens on every step.
- Small servers (≤12 tools) are always loaded; `mcp_deactivate` has no effect
  on them. To stop a small server entirely, the user disables it in the
  dashboard (MCP drawer → Disable) or you `mcp_remove` it.
- Activation is per-session: a new chat starts with only small servers loaded.

## Troubleshooting

- `no MCP server named ...` → run `mcp_list` for exact names.
- `mcp_add` fails → the command/URL is wrong or the server needs env vars;
  re-check the docs. stdio servers need their runtime installed (node/npx,
  python/uvx) — verify with `run_command` (`npx --version` etc.).
- Tools missing after add → server has >12 tools: `mcp_activate` first.
- Server shows `disabled` in `mcp_list` → user turned it off in the dashboard;
  ask them to re-enable, or `mcp_remove` + `mcp_add` to replace it.
