#!/usr/bin/env node
// BrosAi entrypoint: parses argv, dispatches subcommands, builds the live
// session (provider + MCP), then hands off to the REPL, one-shot, or web mode.
// Subcommand implementations live in commands.ts; the interactive loop in
// repl.ts; the web dashboard bridge in web-bridge.ts; terminal UI in ui.ts.
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { C, parseArgs, providersCmd, usage, type CliOpts } from "./ui.ts";
import { authCmd, backupCmd, modelsCmd, setupCmd, skillsCmd, telegramCmd, uninstallCmd } from "./commands.ts";
import { repl } from "./repl.ts";
import { runWebMode } from "./web-bridge.ts";
import { runTurn, syncContextWindow, type Session } from "./session-ui.ts";
import { connectMcpServers, listMcpServers, addMcpServer, removeMcpServer } from "./mcp.ts";
import { resolveProvider, type ResolvedProvider } from "./secrets.ts";
import { ConfigCorruptError, brosDir, readConfig } from "./config.ts";
import { formatCost } from "./pricing.ts";
import { VERSION, pendingUpdate } from "./update.ts";
import { startMemoryGitSync } from "./memory.ts";
import { loadSession, listSessions } from "./session.ts";
import { undoCheckpoint, listCheckpoints, workspaceDiff } from "./checkpoint.ts";
import { addAllowedCommand, removeAllowedCommand, allowedCommands } from "./allow.ts";
import { telegramToolDefs } from "./telegram.ts";
import { MCP_LAZY_MIN_TOOLS } from "./runtime.ts";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "auth") { await authCmd(argv[1], argv[2], argv.slice(3)); return; }
  if (argv[0] === "providers") { providersCmd(); return; }
  if (argv[0] === "models" || argv[0] === "ollama") { await modelsCmd(argv.slice(1)); return; }
  if (argv[0] === "setup") { await setupCmd(); return; }
  if (argv[0] === "telegram") { await telegramCmd(argv.slice(1)); return; }
  if (argv[0] === "public") {
    const pi = argv.indexOf("--port");
    const port = Number(pi >= 0 ? argv[pi + 1] : 0) || Number(process.env.BROS_PUBLIC_PORT) || 8421;
    const { startPublicServer } = await import("./publicweb.ts");
    startPublicServer(port);
    // Per-user agent dashboards (tenantweb) on a second port — point a
    // hostname like app.<public-host> at it. Same pb_session cookie auth.
    const tport = Number(process.env.BROS_TENANT_PORT) || port + 1;
    const { startTenantServer } = await import("./tenantweb.ts");
    startTenantServer(tport);
    return;
  }
  if (argv[0] === "sessions") {
    const list = listSessions();
    if (!list.length) console.log("No saved sessions.");
    for (const s of list) console.log(`  ${s.file}  ${s.updatedAt}  ${s.provider}/${s.model}  turns=${s.turns}  ${s.cwd}`);
    return;
  }
  if (argv[0] === "checkpoints" || argv[0] === "undo" || argv[0] === "diff") {
    const { opts, positional } = parseArgs(argv.slice(1));
    if (argv[0] === "diff") {
      const d = await workspaceDiff(opts.cwd);
      console.log(d ?? "no checkpoints for this workspace");
      return;
    }
    if (argv[0] === "checkpoints") {
      const cps = listCheckpoints(opts.cwd);
      if (!cps.length) console.log("No checkpoints for this workspace.");
      for (const cp of cps.slice(-20).reverse()) console.log(`  ${cp.hash.slice(0, 7)}  ${cp.time}  ${cp.label.slice(0, 60)}`);
      return;
    }
    const n = Math.max(1, Number(positional[0]) || 1);
    const cp = await undoCheckpoint(opts.cwd, n);
    if (cp) console.log(C.green(`restored workspace to before: ${cp.label} (${cp.hash.slice(0, 7)})`));
    else console.log(C.yellow("no checkpoints to undo (is git installed? has brosai run here before?)"));
    return;
  }
  if (argv[0] === "mcp") {
    const sub = argv[1];
    if (sub === "add") {
      const name = argv[2];
      const rest = argv.slice(3);
      const urlIdx = rest.indexOf("--url");
      if (urlIdx >= 0) {
        const url = rest[urlIdx + 1];
        const headers: Record<string, string> = {};
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === "--header" && rest[i + 1]) {
            const kv = rest[i + 1]; const eq = kv.indexOf("=");
            if (eq > 0) headers[kv.slice(0, eq)] = kv.slice(eq + 1);
            i++;
          }
        }
        if (!name || !url) { console.error(C.red("Usage: brosai mcp add <name> --url <http-url> [--header K=V]")); process.exit(2); }
        addMcpServer(name, { url, headers: Object.keys(headers).length ? headers : undefined });
        console.log(C.green(`MCP server "${name}" added (HTTP): ${url}`));
        console.log(C.dim("It will connect on next brosai run."));
        return;
      }
      const sep = rest.indexOf("--");
      const env: Record<string, string> = {};
      let cmdParts: string[];
      if (sep >= 0) {
        const optsPart = rest.slice(0, sep);
        for (let i = 0; i < optsPart.length; i++) {
          if (optsPart[i] === "--env" && optsPart[i + 1]) {
            const kv = optsPart[i + 1];
            const eq = kv.indexOf("=");
            if (eq > 0) env[kv.slice(0, eq)] = kv.slice(eq + 1);
            i++;
          }
        }
        cmdParts = rest.slice(sep + 1);
      } else {
        cmdParts = rest;
      }
      if (!name || !cmdParts.length) { console.error(C.red("Usage: brosai mcp add <name> [--env KEY=VAL] -- <command> [args...]")); process.exit(2); }
      addMcpServer(name, { command: cmdParts[0], args: cmdParts.slice(1), env: Object.keys(env).length ? env : undefined });
      console.log(C.green(`MCP server "${name}" added: ${cmdParts.join(" ")}`));
      console.log(C.dim("It will connect on next brosai run."));
      return;
    }
    if (sub === "rm" || sub === "remove") {
      const name = argv[2];
      if (!name) { console.error(C.red("Usage: brosai mcp rm <name>")); process.exit(2); }
      removeMcpServer(name);
      console.log(C.green(`MCP server "${name}" removed`));
      return;
    }
    const servers = listMcpServers();
    const names = Object.keys(servers);
    if (!names.length) { console.log("No MCP servers configured. Add one: brosai mcp add <name> -- <command> [args...]"); return; }
    for (const n of names) {
      const s = servers[n];
      console.log(`  ${C.bold(n)}  ${s.command} ${(s.args ?? []).join(" ")}`);
    }
    return;
  }
  if (argv[0] === "allow") {
    const sub = argv[1];
    const pat = argv.slice(2).join(" ").trim();
    if (sub === "add" && pat) { addAllowedCommand(pat); console.log(C.green(`allowed: ${pat}`)); return; }
    if ((sub === "rm" || sub === "remove") && pat) { removeAllowedCommand(pat); console.log(C.green(`removed: ${pat}`)); return; }
    const list = allowedCommands();
    if (!list.length) console.log("No allowlisted patterns. Usage: brosai allow add \"npm test*\"");
    else for (const p of list) console.log(`  ${p}`);
    return;
  }

  if (argv[0] === "skills") { skillsCmd(argv.slice(1)); return; }
  if (argv[0] === "backup") { await backupCmd(argv.slice(1)); return; }
  if (argv[0] === "uninstall") { await uninstallCmd(argv.slice(1)); return; }
  const { opts, positional, command } = parseArgs(argv);
  if (command === "help") { usage(); return; }
  if (command === "version") { console.log(`brosai ${VERSION}`); return; }
  if (argv[0] === "doctor") {
    const { runDoctor } = await import("./doctor.ts");
    await runDoctor(argv.includes("--deep"));
    return;
  }
  if (argv[0] === "update") {
    const { selfUpdate } = await import("./update.ts");
    try { console.log(await selfUpdate()); }
    catch (e) { console.error(C.red(`update failed: ${e instanceof Error ? e.message : String(e)}`)); process.exit(1); }
    return;
  }

  // First-run guide: no providers configured and nothing overridden -> wizard
  if (!Object.keys(readConfig().providers).length && !opts.provider && !opts.apiKey && process.stdin.isTTY) {
    await setupCmd();
  }

  let provider: ResolvedProvider;
  try {
    provider = resolveProvider({ providerId: opts.provider, model: opts.model, baseUrl: opts.baseUrl, apiKey: opts.apiKey });
  } catch (e) {
    console.error(C.red(`error: ${e instanceof Error ? e.message : String(e)}`));
    process.exit(1);
  }

  syncContextWindow(opts, provider);
  startMemoryGitSync();
  const session: Session = { provider, cwd: opts.cwd, mode: opts.mode, history: [], usage: { input: 0, output: 0 }, costUsd: null, steps: 0, approveState: { all: false, approved: new Set() }, todos: [], pendingImages: [] };

  let mcp = await connectMcpServers((m) => console.error(C.dim(`warn: ${m}`)));
  if (mcp.servers.length) {
    const nTools = mcp.toolDefs.length;
    console.error(C.dim(`mcp: connected ${mcp.servers.join(", ")} (${nTools} tools)`));
    session.mcpDefs = mcp.toolDefs;
  }
  const tgDefs = telegramToolDefs();
  if (tgDefs.length) session.mcpDefs = [...(session.mcpDefs ?? []), ...tgDefs];
  process.on("exit", () => mcp.close());
  const reconnectMcp = async () => {
    const r = await mcp.sync(); // only changed servers reconnect; the rest keep running
    session.mcpDefs = [...mcp.toolDefs, ...tgDefs];
    console.error(C.dim(`mcp: synced ${mcp.servers.join(", ") || "(none)"} (${mcp.toolDefs.length} tools)`));
    return r;
  };
  session.mcpCtl = {
    list: () => Object.entries(listMcpServers()).map(([name, s]) => ({
      name,
      transport: s.url ? "http" : "stdio",
      disabled: !!s.disabled,
      tools: (session.mcpDefs ?? []).filter((d) => d.mcpServer === name).length,
      activated: (session.mcpActivated?.has(name) ?? false) || (session.mcpDefs ?? []).filter((d) => d.mcpServer === name).length <= MCP_LAZY_MIN_TOOLS,
      manual: !!s.manual,
    })),
    activate: (name) => {
      const defs = (session.mcpDefs ?? []).filter((d) => d.mcpServer === name);
      if (!defs.length) return { ok: false, error: `no MCP server named "${name}" with connected tools (check mcp_list)` };
      session.mcpActivated ??= new Set();
      session.mcpActivated.add(name);
      return { ok: true, tools: defs.map((d) => ({ name: d.name, description: d.description.replace(/^\[MCP:[^\]]+\]\s*/, "") })) };
    },
    deactivate: (name) => {
      session.mcpActivated?.delete(name);
      return { ok: true };
    },
    add: async (name, cfg) => {
      try {
        addMcpServer(name, cfg);
        const syncRes = await reconnectMcp();
        if (syncRes.errors[name]) return { ok: false, error: syncRes.errors[name] };
        const prefix = `mcp__${name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40)}__`;
        return { ok: true, tools: mcp.toolDefs.filter((d) => d.name.startsWith(prefix)).length };
      } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
    },
    remove: async (name) => {
      try {
        if (!listMcpServers()[name]) return { ok: false, error: `no MCP server named "${name}"` };
        removeMcpServer(name);
        await reconnectMcp();
        return { ok: true };
      } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
    },
  };
  const wantResume = opts.resume ?? (opts.continueSession ? "__latest__" : undefined);
  if (wantResume) {
    const saved = loadSession(wantResume === "__latest__" ? undefined : wantResume);
    if (saved) {
      session.history = saved.history;
      session.sessionFile = opts.resume ?? listSessions()[0]?.file;
      session.loadedTools = saved.loadedTools?.length ? new Set(saved.loadedTools) : undefined;
      console.log(C.dim(`resumed session (${saved.history.length} messages, ${saved.provider}/${saved.model})`));
      try { provider = { ...provider, model: saved.model }; session.provider = provider; } catch {}
    } else {
      console.log(C.yellow(`no session found${opts.resume ? ` for ${opts.resume}` : ""}`));
    }
  }
  const ac = new AbortController();
  process.on("SIGINT", () => ac.abort());

  if (argv[0] === "web") {
    const pi = argv.indexOf("--port");
    const port = Number(pi >= 0 ? argv[pi + 1] : 0) || Number(process.env.BROS_WEB_PORT) || 8420;
    // Dashboard sessions default to the last chosen workspace, else ~/.brosai.
    // An explicit --cwd flag always wins.
    if (!argv.includes("--cwd")) {
      let saved: string | undefined;
      try { saved = readConfig().workspace; } catch {}
      let target = brosDir();
      if (saved) {
        try { if (statSync(saved).isDirectory()) target = saved; } catch {}
      }
      if (resolve(target) !== resolve(opts.cwd)) { opts.cwd = target; session.cwd = target; }
    }
    await runWebMode({ port, opts, session, provider, mcp, reconnectMcp });
  }

  const prompt = positional.join(" ");
  if (prompt) {
    if (opts.json) {
      const text = await runTurn(session, prompt, opts);
      console.log(JSON.stringify({ type: "final", text, usage: session.usage, steps: session.steps }));
    } else {
      await runTurn(session, prompt, opts);
      console.log("");
      console.log(C.dim(`-- ${provider.def.name}/${provider.model} - ${session.steps} steps - ${session.usage.input}+${session.usage.output} tokens - est ${formatCost(session.costUsd)}`));
    }
    mcp.close();
    return;
  }

  pendingUpdate().then((v) => {
    if (v) console.log(C.yellow(`\nupdate available: v${v} — run 'brosai update'`));
  }).catch(() => {});
  console.log(C.dim(`${C.bold("BrosAi")} ${provider.def.name}/${provider.model} mode=${opts.mode} cwd=${opts.cwd} - /help for commands`));
  try {
    await repl(session, opts);
  } finally {
    mcp.close();
  }
}

main().catch((e) => {
  if (e instanceof ConfigCorruptError) { console.error(C.red(`error: ${e.message}`)); process.exit(1); }
  console.error(C.red(`fatal: ${e instanceof Error ? e.stack ?? e.message : String(e)}`));
  process.exit(1);
});
