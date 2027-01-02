#!/usr/bin/env node
import { createInterface } from "node:readline";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { panel, kvCard } from "./tui.ts";
import { getProvider, PROVIDERS } from "./secrets.ts";
import { readConfig } from "./config.ts";
import { VERSION } from "./update.ts";

const PLAIN = !process.stdout.isTTY || Boolean(process.env.NO_COLOR);
export const C = PLAIN
  ? { dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s, red: (s: string) => s }
  : {
      dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
      bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
      cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
      green: (s: string) => `\x1b[32m${s}\x1b[0m`,
      yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
      red: (s: string) => `\x1b[31m${s}\x1b[0m`,
    };

export interface CliOpts {
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  cwd: string;
  yes: boolean;
  json: boolean;
  maxSteps: number;
  continueSession?: boolean;
  resume?: string;
  noCheckpoint: boolean;
  mode: "act" | "plan";
  contextWindow: number;
  raw: boolean;
  images?: string[];
  /** Default reasoning effort ("high"|"medium"|"low"|"none"); the web dashboard can override per message. */
  reasoning?: string;
  approveFn?: (cmd: string) => Promise<boolean>;
  askFn?: (q: { question: string; options?: string[] }) => Promise<string | null>;
}

export function parseArgs(argv: string[]): { opts: CliOpts; positional: string[]; command?: string } {
  // 0 = unset: syncContextWindow picks the per-model default (or a server probe).
  const opts: CliOpts = { cwd: process.cwd(), yes: false, json: false, maxSteps: 500, noCheckpoint: false, mode: "act", contextWindow: Number(process.env.BROSAI_CONTEXT_WINDOW) || 0, raw: false };
  const positional: string[] = [];
  let command: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case "--provider": case "-p": opts.provider = next(); break;
      case "--model": case "-m": opts.model = next(); break;
      case "--base-url": opts.baseUrl = next(); break;
      case "--api-key": case "-k": opts.apiKey = next(); break;
      case "--cwd": opts.cwd = resolve(next()); break;
      case "--yes": case "-y": opts.yes = true; break;
      case "--json": opts.json = true; break;
      case "--max-steps": opts.maxSteps = Number(next()) || 500; break;
      case "--continue": case "-c": opts.continueSession = true; break;
      case "--resume": opts.resume = next(); break;
      case "--no-checkpoint": opts.noCheckpoint = true; break;
      case "--plan": opts.mode = "plan"; break;
      case "--context-window": opts.contextWindow = Number(next()) || opts.contextWindow; break;
      case "--raw": opts.raw = true; break;
      case "--port": next(); break; // consumed by `brosai web`
      case "--image": case "-i": {
        try { opts.images = [...(opts.images ?? []), imageDataUrl(next())]; }
        catch (e) { console.error(C.red(String(e instanceof Error ? e.message : e))); process.exit(2); }
        break;
      }
      case "--mode": {
        const m = next();
        if (m !== "act" && m !== "plan") { console.error(C.red(`Unknown mode: ${m}`)); process.exit(2); }
        opts.mode = m;
        break;
      }
      case "--help": case "-h": command = "help"; break;
      case "--version": case "-v": command = "version"; break;
      default:
        if (a.startsWith("-")) { console.error(C.red(`Unknown flag: ${a}`)); process.exit(2); }
        positional.push(a);
    }
  }
  return { opts, positional, command };
}

const IMAGE_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp" };
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export function imageDataUrl(path: string): string {
  const p = resolve(path);
  const st = statSync(p);
  if (!st.isFile()) throw new Error(`not a file: ${path}`);
  if (st.size > MAX_IMAGE_BYTES) throw new Error(`image too large (${(st.size / 1e6).toFixed(1)}MB > 8MB): ${path}`);
  const ext = p.split(".").pop()?.toLowerCase() ?? "";
  const mime = IMAGE_MIME[ext];
  if (!mime) throw new Error(`unsupported image type .${ext} (png/jpg/gif/webp/bmp): ${path}`);
  return `data:${mime};base64,${readFileSync(p).toString("base64")}`;
}

export function usage(): void {
  console.log(`${C.bold("BrosAi")} — personal CLI coding agent

${C.bold("Usage:")}
  brosai "your task"          Run a one-shot task
  brosai                     Interactive REPL
  brosai auth <provider>     Save an API key for a provider
  brosai providers           List providers and key status

${C.bold("Flags:")}
  -p, --provider <id>   Provider id
  -m, --model <id>      Model override
  -k, --api-key <key>   Per-run API key (not saved)
  --base-url <url>      Custom OpenAI-compatible base URL
  --cwd <path>          Workspace directory (default: cwd)
  -y, --yes             Auto-approve all commands
                        (read-only commands and allowlisted patterns never prompt)
  --json                Emit JSON events (for scripting)
  --max-steps <n>       Max agent steps (default 500)
  -c, --continue         Resume the most recent session
  --resume <file>        Resume a specific session file
  --no-checkpoint        Disable git shadow-repo checkpoints
  --plan                 Plan mode: read-only tools, outputs a plan only
  --mode <act|plan>      Agent mode (default: act)
  --context-window <n>   Context window in tokens for auto-compaction (default: per-model)
  -i, --image <path>     Attach an image (png/jpg/gif/webp/bmp, <=8MB); repeatable
  brosai sessions        List saved sessions
  brosai checkpoints     List checkpoints for this workspace
  brosai undo [n]        Restore workspace to before the last n turns
  brosai allow           List auto-approved command patterns
  brosai allow add <pat> Always approve commands matching pattern (* wildcard)
  brosai allow rm <pat>  Remove an approved pattern
  brosai diff            Show changes since the last checkpoint
  brosai doctor [--deep] Diagnose config, provider, MCP, and environment
  brosai mcp             List configured MCP servers
  brosai mcp add <n> -- <cmd> [args]   Add an MCP server (stdio)
  brosai mcp rm <n>      Remove an MCP server
  brosai models          List Ollama models on the configured server
  brosai models use <m>  Select an Ollama model (sets ollama as provider)
  brosai models url <u>  Set Ollama server URL (e.g. http://vm-ip:11434)
  brosai telegram setup [token]   Connect a Telegram bot to this machine (one-time pairing)
  brosai telegram        Chat with the agent from Telegram (bot mode; approvals via buttons)
  brosai telegram status|test|logout
  brosai skills                List installed skills (global + project)
  brosai skills add <name> <file.md> [--project]  Install a SKILL.md as a skill
  brosai skills rm <name>          Remove a skill
  brosai skills show <name>        Print a skill's content
  brosai public [--port <n>]       Multi-user public chat server (register/login, chat-only, no content stored)

${C.bold("Providers:")} ${PROVIDERS.map((p) => p.id).join(", ")}
${C.bold("Env vars:")} BROSAI_PROVIDER, BROSAI_MODEL, BROSAI_API_KEY, BROS_DIR, BROS_CONFIG_PATH, BROS_WEB_TOKEN, BROS_NO_BROWSER

${C.bold("REPL commands:")} /status  /provider(s)  /model  /mode  /cd  /allow  /memory  /sessions  /resume  /files  /image  /export  /cost  /diff  /undo  /checkpoints  /context  /compact  /doctor  /clear  /help  /exit
${C.dim("Ctrl+C interrupts the current turn (press again to exit). Tab completes slash commands, provider/model/mode args, /cd and /image paths.")}

${C.dim("Security defaults protect you — approvals, workspace sandbox, log redaction. You can loosen them (trusted mode, allow patterns, -y) if you understand the risks; that's your call, not a bug.")}`);
}

export function keyStatus(providerId: string): string {
  const cfg = readConfig();
  const stored = cfg.providers[providerId]?.settings?.apiKey;
  const def = getProvider(providerId);
  if (def?.noKey) return C.dim("not needed");
  const envHit = def?.apiKeyEnv.find((e) => process.env[e]);
  if (stored) return C.green("config") + C.dim(" (saved)");
  if (envHit) return C.green(envHit);
  return C.red("none");
}

export function providersCmd(): void {
  console.log(C.bold("Providers:\n"));
  const last = readConfig().lastUsedProvider;
  for (const p of PROVIDERS) {
    const cur = last === p.id ? C.cyan(" <- last used") : "";
    console.log(`  ${C.bold(p.id.padEnd(16))} ${p.name.padEnd(24)} key: ${keyStatus(p.id)}${cur}`);
  }
}


export async function promptHidden(question: string): Promise<string> {
  process.stdout.write(question);
  return new Promise((resolveP) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode?.(true);
    stdin.resume();
    let buf = "";
    const onData = (d: Buffer) => {
      for (const ch of d.toString()) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode?.(false);
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stdout.write("\n");
          resolveP(buf);
          return;
        } else if (ch === "") { process.exit(130); }
        else if (ch === "\b" || ch === "") { buf = buf.slice(0, -1); process.stdout.write("\b \b"); }
        else { buf += ch; process.stdout.write("*"); }
      }
    };
    stdin.on("data", onData);
  });
}

export function ollamaApiRoot(): string {
  const cfgBase = readConfig().providers.ollama?.settings?.baseUrl;
  const defBase = getProvider("ollama")?.baseUrl ?? "http://localhost:11434/v1";
  const raw = (process.env.BROSAI_OLLAMA_URL?.trim() || process.env.OLLAMA_BASE_URL?.trim() || cfgBase || defBase).replace(/\/+$/, "");
  return raw.endsWith("/v1") ? raw.slice(0, -3) : raw;
}

export async function ollamaModelList(): Promise<{ name: string; size: number }[]> {
  const root = ollamaApiRoot();
  const res = await fetch(`${root}/api/tags`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Ollama API returned HTTP ${res.status} at ${root}`);
  const d = (await res.json()) as any;
  return (d.models ?? []).map((m: any) => ({ name: String(m.name ?? ""), size: Number(m.size ?? 0) })).filter((m) => m.name);
}

export function fmtSize(bytes: number): string {
  if (!bytes) return "";
  return `${(bytes / 1e9).toFixed(1)}GB`;
}


let activeRepl: ReturnType<typeof createInterface> | null = null;
export function setActiveRepl(rl: ReturnType<typeof createInterface> | null): void { activeRepl = rl; }
export function getActiveRepl(): ReturnType<typeof createInterface> | null { return activeRepl; }

/** Prompt a single line on stdin, pausing the active REPL so keys aren't echoed twice. */
export async function ask(question: string): Promise<string> {
  if (!process.stdin.isTTY) return "";
  const stdin = process.stdin;
  // Detach the REPL's keypress listener so keys aren't echoed/buffered twice.
  const priorKeypress = stdin.listeners("keypress");
  activeRepl?.pause();
  const rl = createInterface({ input: stdin, output: process.stdout });
  for (const l of priorKeypress) stdin.removeListener("keypress", l);
  try {
    return await new Promise<string>((r) => rl.question(question, r)).then((a) => a.trim());
  } finally {
    rl.close();
    for (const l of priorKeypress) stdin.on("keypress", l);
    activeRepl?.resume();
    activeRepl?.prompt();
  }
}

export async function pickFromList(title: string, items: string[], allowCustom = true): Promise<string> {
  if (items.length) {
    console.log(C.bold(`\n${title}:`));
    items.slice(0, 20).forEach((it, i) => console.log(`  ${i + 1}) ${it}`));
    const ans = await ask(`Choose [1-${Math.min(items.length, 20)}${allowCustom ? " or type a model name" : ""}]: `);
    const n = Number(ans);
    if (n >= 1 && n <= items.length) return items[n - 1];
    if (ans.trim()) return ans.trim();
  }
  return (await ask(`${title} (model name): `)).trim();
}

