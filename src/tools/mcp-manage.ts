import type { ToolContext, ToolDef, ToolResult } from "./types.ts";

export const MCP_MANAGE_TOOLS: ToolDef[] = [
  {
    name: "mcp_list",
    description: "List MCP servers configured for BrosAi. Their tools appear as mcp__<server>__<tool>.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_args: any, ctx: ToolContext): Promise<ToolResult> {
      if (!ctx.mcp) return { ok: false, output: "MCP management is not available in this context" };
      const list = ctx.mcp.list();
      return {
        ok: true,
        output: list.length
          ? list.map((s) => `${s.name} (${s.transport}, ${s.tools} tools${s.disabled ? ", disabled" : s.manual && !s.activated ? ", manual — mcp_activate asks the user first" : s.activated ? "" : ", not activated — use mcp_activate"})`).join("\n")
          : "No MCP servers configured",
      };
    },
  },
  {
    name: "mcp_add",
    description: "Install/connect an MCP server for BrosAi. stdio: provide command + args (e.g. command=\"npx\", args=[\"-y\",\"@modelcontextprotocol/server-memory\"]). HTTP: provide url (+ optional headers). Requires user approval. On success its tools become available immediately as mcp__<name>__<tool>.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Server name (used in mcp__<name>__ tool prefix)" },
        command: { type: "string", description: "stdio: executable, e.g. npx, uvx, node" },
        args: { type: "array", items: { type: "string" }, description: "stdio: arguments for the command" },
        env: { type: "object", description: "stdio: extra environment variables" },
        url: { type: "string", description: "http: server URL" },
        headers: { type: "object", description: "http: request headers" },
      },
      required: ["name"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      if (!ctx.mcp) return { ok: false, output: "MCP management is not available in this context" };
      const name = String(args.name ?? "").trim();
      if (!name) return { ok: false, output: "mcp_add requires a name" };
      const cfg = {
        command: args.command ? String(args.command) : undefined,
        args: Array.isArray(args.args) ? args.args.map(String) : undefined,
        env: args.env && typeof args.env === "object" ? args.env : undefined,
        url: args.url ? String(args.url) : undefined,
        headers: args.headers && typeof args.headers === "object" ? args.headers : undefined,
      };
      if (!cfg.command && !cfg.url) return { ok: false, output: "Provide either command (stdio) or url (http)" };
      if (cfg.command && cfg.url) return { ok: false, output: "Provide either command or url, not both" };
      const desc = cfg.url ? `mcp add ${name} (http: ${cfg.url})` : `mcp add ${name} (stdio: ${[cfg.command, ...(cfg.args ?? [])].join(" ")})`;
      if (ctx.approve && !(await ctx.approve(desc))) return { ok: false, output: "Denied by user" };
      const r = await ctx.mcp.add(name, cfg);
      if (!r.ok) return { ok: false, output: r.error ?? "failed to add MCP server" };
      return { ok: true, output: `MCP server "${name}" connected — ${r.tools ?? 0} tool(s) available as mcp__${name}__* (call mcp_activate "${name}" first if they don't appear)` };
    },
  },
  {
    name: "mcp_remove",
    description: "Remove a configured MCP server and disconnect it. Its mcp__<name>__* tools stop working.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "Server name to remove" } },
      required: ["name"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      if (!ctx.mcp) return { ok: false, output: "MCP management is not available in this context" };
      const name = String(args.name ?? "").trim();
      if (!name) return { ok: false, output: "mcp_remove requires a name" };
      const desc = `mcp remove ${name}`;
      if (ctx.approve && !(await ctx.approve(desc))) return { ok: false, output: "Denied by user" };
      const r = await ctx.mcp.remove(name);
      return r.ok ? { ok: true, output: `MCP server "${name}" removed` } : { ok: false, output: r.error ?? "failed to remove" };
    },
  },
  {
    name: "mcp_activate",
    description: "Load an MCP server's tools into the active toolset for the rest of this session. Servers with many tools stay hidden until activated (their schemas would cost tokens on every step). Servers flagged manual require the user's approval — mcp_activate will ask them first; only call it when the user intends to use that server. After activation its tools can be called directly as mcp__<server>__<tool>. Use mcp_list to see server names.",
    parameters: {
      type: "object",
      properties: { server: { type: "string", description: "MCP server name, exactly as shown by mcp_list" } },
      required: ["server"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      if (!ctx.mcp) return { ok: false, output: "MCP management is not available in this context" };
      const name = String(args.server ?? "").trim();
      if (!name) return { ok: false, output: "mcp_activate requires a server name" };
      const entry = ctx.mcp.list().find((s) => s.name === name);
      if (entry?.manual && !entry.activated) {
        if (!ctx.ask) {
          return { ok: false, output: `"${name}" is a manual MCP server — the user must approve activation. Ask them to confirm, or tell them to run mcp_activate "${name}" themselves.` };
        }
        const ans = await ctx.ask({
          question: `Enable MCP server "${name}"? Its tools will be available to the agent for the rest of this session.`,
          options: ["Enable", "Not now"],
        });
        if (!ans || !/^(enable|yes|y|ok|sure)/i.test(ans.trim())) {
          return { ok: false, output: `user declined — "${name}" stays unloaded` };
        }
      }
      const r = ctx.mcp.activate(name);
      if (!r.ok) return { ok: false, output: r.error ?? "failed to activate" };
      const tools = r.tools ?? [];
      const listing = tools.slice(0, 60).map((t) => `- ${t.name}: ${t.description}`).join("\n");
      return {
        ok: true,
        output: `Activated "${name}" — ${tools.length} tool(s) now available:\n${listing}${tools.length > 60 ? `\n…[${tools.length - 60} more]` : ""}`,
      };
    },
  },
  {
    name: "mcp_deactivate",
    description: "Unload an MCP server's tools from the active toolset for the rest of this session — frees prompt tokens when a big server is no longer needed. The server stays configured; call mcp_activate to load it again. Does not affect small servers (<=12 tools) that are always loaded.",
    parameters: {
      type: "object",
      properties: { server: { type: "string", description: "MCP server name, exactly as shown by mcp_list" } },
      required: ["server"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      if (!ctx.mcp?.deactivate) return { ok: false, output: "MCP deactivation is not available in this context" };
      const name = String(args.server ?? "").trim();
      if (!name) return { ok: false, output: "mcp_deactivate requires a server name" };
      const r = ctx.mcp.deactivate(name);
      return r.ok ? { ok: true, output: `Deactivated "${name}" — its tools are unloaded for this session (mcp_activate to reload)` } : { ok: false, output: r.error ?? "failed to deactivate" };
    },
  },
];
