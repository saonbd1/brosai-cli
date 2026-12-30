// Tool contract shared by every tool module. No runtime code lives here;
// index.ts re-exports these so existing imports keep working.

export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: any, ctx: ToolContext) => Promise<ToolResult>;
  /** Set on MCP-bridged tools: the config name of the server that owns them. */
  mcpServer?: string;
  /** Tool cannot mutate state (MCP readOnlyHint or built-in read-only) — eligible for parallel execution. */
  readOnly?: boolean;
  /** Deferred-loading group: the tool's schema stays out of prompts until the group (or the tool itself) is activated via load_tools. */
  group?: string;
}

export interface ToolContext {
  cwd: string;
  approve?: (cmd: string) => Promise<boolean> | boolean;
  /** Ask the user a question mid-turn; resolves to their answer, or null when nobody can answer (headless, declined, cancelled). */
  ask?: (q: { question: string; options?: string[] }) => Promise<string | null>;
  todos?: TodoItem[];
  /** When set, only these tool defs may execute (plan mode, MCP bridge). */
  toolDefs?: ToolDef[];
  /** Spawn a child agent (fresh context). Injected by the CLI; absent in plan mode/children. */
  subagent?: (prompt: string, readOnly: boolean) => Promise<string>;
  /** MCP server management with hot-reload. Present in act mode on hosts that support it. */
  mcp?: {
    list(): { name: string; transport: string; disabled?: boolean; tools: number; activated: boolean; manual?: boolean }[];
    add(name: string, cfg: { command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> }): Promise<{ ok: boolean; error?: string; tools?: number }>;
    remove(name: string): Promise<{ ok: boolean; error?: string }>;
    /** Expose a lazy server's tool defs for the rest of the session. */
    activate(name: string): { ok: boolean; error?: string; tools?: { name: string; description: string }[] };
    /** Hide a previously activated server's tools again (frees prompt tokens). */
    deactivate?(name: string): { ok: boolean; error?: string };
  };
  /** Aborts long-running tools (shell, fetch) when the user cancels. */
  signal?: AbortSignal;
  /** Whose "user" memory the memory tool reads/writes (defaults to resolveUserId()). */
  userId?: string;
  /** Deferred tool groups/names activated this session via load_tools. */
  loadedTools?: Set<string>;
  /** Tenant sessions: hide ~/.brosai global skills (they belong to the host). */
  noGlobalSkills?: boolean;
  /** Tenant sessions: force memory scope "user" — "shared" memory feeds the public chat prompt. */
  memoryUserOnly?: boolean;
}

export interface ToolResult {
  ok: boolean;
  output: string;
}
