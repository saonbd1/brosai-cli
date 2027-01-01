// Tool registry: composes the domain modules into TOOLS and dispatches calls.
// Tool implementations live in file-tools.ts, web.ts, session-tools.ts,
// patch.ts and mcp-manage.ts; shared helpers in helpers.ts; the contract
// (ToolDef / ToolContext / ToolResult) in types.ts.
import { FILE_TOOLS } from "./file-tools.ts";
import { WEB_TOOLS } from "./web.ts";
import { SESSION_TOOLS } from "./session-tools.ts";
import { PATCH_TOOLS } from "./patch.ts";
import { MCP_MANAGE_TOOLS } from "./mcp-manage.ts";
import { ANIMATE_MOTION_TOOLS } from "./animate-motion.ts";
import type { ToolContext, ToolDef, ToolResult } from "./types.ts";

export type { TodoItem, ToolDef, ToolContext, ToolResult } from "./types.ts";
export { safePath } from "./helpers.ts";
export { MCP_MANAGE_TOOLS } from "./mcp-manage.ts";
export { imageSourceOrder } from "./web.ts";

function oneLiner(d: string): string {
  const s = d.split(/[.\n]/)[0].trim();
  return s.length > 90 ? s.slice(0, 87) + "…" : s;
}

/** Doc string for load_tools, derived from the groups actually present in TOOLS. */
function deferredGroupsDoc(tools: ToolDef[]): string {
  const groups = new Map<string, string[]>();
  for (const d of tools) if (d.group) groups.set(d.group, [...(groups.get(d.group) ?? []), `${d.name}: ${oneLiner(d.description)}`]);
  const parts = [...groups.entries()].map(([g, names]) => `${g} — ${names.join("; ")}`);
  return parts.length ? ` Available: ${parts.join(" | ")}.` : "";
}

/**
 * Meta-tool that activates deferred tool groups (or individual deferred tools)
 * for the rest of the session. Always visible — it is the router's entry point.
 * Appended after the domain modules so its description can list real groups.
 */
function makeLoadToolsDef(tools: ToolDef[]): ToolDef {
  return {
    name: "load_tools",
    description: `Load deferred tools into the active toolset for the rest of this session. Deferred tool schemas are hidden until loaded, keeping prompts small.${deferredGroupsDoc(tools)} Accepts group names or exact tool names. Already-loaded entries are reported, not duplicated.`,
    parameters: {
      type: "object",
      properties: {
        tools: { type: "array", items: { type: "string" }, description: "Group names (e.g. web, media) or exact tool names to expose" },
      },
      required: ["tools"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const req = Array.isArray(args?.tools) ? args.tools.map(String).map((s: string) => s.trim()).filter(Boolean) : [];
      if (!req.length) return { ok: false, output: "load_tools requires a non-empty tools array" };
      const groups = new Map<string, string[]>();
      for (const d of tools) if (d.group) groups.set(d.group, [...(groups.get(d.group) ?? []), d.name]);
      const loaded = (ctx.loadedTools ??= new Set<string>());
      const lines: string[] = [];
      for (const r of req) {
        if (groups.has(r)) {
          if (loaded.has(r)) lines.push(`${r}: already loaded`);
          else { loaded.add(r); lines.push(`${r}: loaded — ${groups.get(r)!.join(", ")}`); }
          continue;
        }
        const t = tools.find((d) => d.name === r);
        if (!t) return { ok: false, output: `Unknown tool or group: ${r}` };
        if (!t.group) { lines.push(`${r}: always available`); continue; }
        if (loaded.has(t.group)) lines.push(`${r}: already loaded (group ${t.group})`);
        else if (loaded.has(r)) lines.push(`${r}: already loaded`);
        else { loaded.add(r); lines.push(`${r}: loaded (from group ${t.group})`); }
      }
      return { ok: true, output: lines.join("\n") };
    },
  };
}

export const TOOLS: ToolDef[] = [...FILE_TOOLS, ...WEB_TOOLS, ...SESSION_TOOLS, ...PATCH_TOOLS, ...ANIMATE_MOTION_TOOLS];
TOOLS.push(makeLoadToolsDef(TOOLS));

export function toolSpecs() {
  return TOOLS.map(({ name, description, parameters }) => ({ name, description, parameters }));
}

export async function runTool(name: string, argsJson: string, ctx: ToolContext): Promise<ToolResult> {
  const tool = (ctx.toolDefs ?? TOOLS).find((t) => t.name === name);
  if (!tool) return { ok: false, output: `Unknown tool: ${name}` };
  let args: any;
  try { args = JSON.parse(argsJson || "{}"); } catch (e) {
    return { ok: false, output: `Invalid JSON arguments: ${e}` };
  }
  try {
    return await tool.execute(args, ctx);
  } catch (e) {
    return { ok: false, output: `Tool error: ${e instanceof Error ? e.message : String(e)}` };
  }
}
