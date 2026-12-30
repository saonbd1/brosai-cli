import { createInterface } from "node:readline";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { C, parseArgs, promptHidden, pickFromList, keyStatus, fmtSize, ollamaApiRoot, ollamaModelList, ask, type CliOpts } from "./ui.ts";
import { connectMcpServers, listMcpServers, addMcpServer, removeMcpServer, setMcpServerDisabled } from "./mcp.ts";
import { isProviderConfigured, resolveProvider, storeKey, getProvider, PROVIDERS, execApiKeyCmd, type ResolvedProvider } from "./secrets.ts";
import { brosDir, readConfig, writeConfig, saveProviderSettings, setLastUsedProvider } from "./config.ts";
import { VERSION } from "./update.ts";
import { loadMemoryPrompt, memorySummary, resolveUserId, startMemoryGitSync } from "./memory.ts";
import { listSkills, getSkill, saveSkill, removeSkill, readSkillFile, projectSkillsDir, globalSkillsDir } from "./skills.ts";
import { telegramToolDefs, runTelegramBot, pairChat, saveTelegramConfig, clearTelegramConfig, telegramSettings, verifyToken, sendText } from "./telegram.ts";
import { saveSession, loadSession, listSessions } from "./session.ts";
import { syncContextWindow } from "./session-ui.ts";
import { runRuntimeTurn, MCP_LAZY_MIN_TOOLS, type SessionState } from "./runtime.ts";
import { formatCost } from "./pricing.ts";
import { panel, kvCard } from "./tui.ts";

export async function modelsCmd(args: string[]): Promise<void> {
  const sub = args[0];
  if (sub === "use" || sub === "select") {
    const model = args.slice(1).join(" ").trim();
    if (!model) { console.error(C.red("Usage: brosai models use <model>")); process.exit(2); }
    saveProviderSettings("ollama", { model }, { setLastUsed: true });
    console.log(C.green(`ollama model -> ${model} (saved, set as default provider)`));
    return;
  }
  if (sub === "url") {
    const url = args.slice(1).join(" ").trim();
    if (!url) { console.error(C.red("Usage: brosai models url <base-url> e.g. http://192.168.1.10:11434")); process.exit(2); }
    let base = url.replace(/\/+$/, "");
    if (!/\/v1$/.test(base)) base += "/v1";
    saveProviderSettings("ollama", { baseUrl: base }, { setLastUsed: false });
    console.log(C.green(`ollama server -> ${base}`));
    return;
  }
  // list
  try {
    const models = await ollamaModelList();
    const cur = readConfig().providers.ollama?.settings;
    console.log(C.bold(`Ollama server: ${ollamaApiRoot()}\n`));
    if (!models.length) { console.log(C.dim("No models installed. Install one: ollama pull qwen2.5:7b-instruct")); return; }
    for (const m of models) {
      const mark = cur?.model === m.name ? C.cyan(" <- current") : "";
      console.log(`  ${m.name.padEnd(40)} ${fmtSize(m.size)}${mark}`);
    }
    if (!cur?.model) console.log(C.dim("\nSelect one: brosai models use <name>"));
  } catch (e) {
    console.error(C.red(`error: ${e instanceof Error ? e.message : String(e)}`));
    console.error(C.dim("Tip: set server with 'brosai models url http://<host>:11434' or BROSAI_OLLAMA_URL env"));
    process.exit(1);
  }
}


export async function githubAuthFlow(): Promise<void> {
  const { connectGitHub } = await import("./services.ts");
  try {
    console.log(await connectGitHub());
  } catch (e) {
    console.error(C.red(`error: ${e instanceof Error ? e.message : String(e)}`));
    process.exit(1);
  }
}

export async function fetchModelList(baseUrl: string, apiKey?: string): Promise<string[]> {
  try {
    const root = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
    const urls = [`${baseUrl.replace(/\/+$/, "")}/models`, `${root}/api/tags`];
    const headers: Record<string, string> = {};
    if (apiKey?.trim()) headers.authorization = `Bearer ${apiKey.trim()}`;
    for (const u of urls) {
      const res = await fetch(u, { signal: AbortSignal.timeout(8_000), headers });
      if (!res.ok) continue;
      const d: any = await res.json();
      const names = (d.data ?? d.models ?? []).map((m: any) => String(m.id ?? m.name ?? "")).filter(Boolean);
      if (names.length) return names;
    }
  } catch {}
  return [];
}

export async function setupCmd(): Promise<void> {
  console.log(C.dim("→ Starting setup wizard…\n"));
  console.log(panel([
    "Let's configure your BrosAi installation.",
    "Press Ctrl+C at any time to exit.",
  ], { title: "BrosAi Setup Wizard", color: "magenta", style: "single" }));
  console.log("");
  console.log(C.dim("We'll walk you through:"));
  console.log(C.dim("  1. Model & Provider — choose your AI provider and model"));
  console.log(C.dim("  2. Connection test — verify the provider answers\n"));
  const list = PROVIDERS.filter((p) => p.id !== "custom");
  list.forEach((p, i) => console.log(`  ${i + 1}) ${p.name}${p.noKey ? " (no key needed)" : ""}`));
  console.log(`  ${list.length + 1}) Custom OpenAI-compatible endpoint`);
  const sel = await ask(`Choose [1-${list.length + 1}]: `);
  const n = Number(sel);
  const def = n >= 1 && n <= list.length ? list[n - 1] : getProvider("custom")!;

  let apiKey: string | undefined;
  let baseUrl = def.baseUrl;
  let model: string | undefined;

  if (def.id === "ollama") {
    baseUrl = (await ask(`Ollama server URL [${def.baseUrl}]: `)).trim() || def.baseUrl;
  } else if (def.id === "custom" || (def.noKey && !def.baseUrl)) {
    // Self-hosted endpoint slots (colibri/vision/coder): no built-in URL —
    // ask for it, and allow an optional API key.
    baseUrl = (await ask("Base URL (e.g. http://host:11434/v1 or https://host/v1): ")).trim();
    if (!baseUrl) { console.error(C.red("Base URL required")); process.exit(2); }
    apiKey = (await ask("API key (leave empty if none): ")).trim() || undefined;
  } else {
    apiKey = await promptHidden(`API key for ${def.name}: `);
    if (!apiKey?.trim()) { console.error(C.red("Empty key")); process.exit(2); }
    apiKey = apiKey.trim();
  }

  const discovered = await fetchModelList(baseUrl!);
  const fallbacks = def.models ?? [];
  const choices = [...new Set([...discovered, ...fallbacks])];
  if (choices.length) model = await pickFromList("Select model", choices);
  else model = (await ask("Model name: ")).trim();
  if (!model) { console.error(C.red("Model required")); process.exit(2); }

  // Preserve apiKeyCmd/fastModel/contextWindow if the provider was already configured.
  const prev = readConfig().providers[def.id]?.settings ?? {};
  saveProviderSettings(def.id, { ...prev, apiKey, model, baseUrl }, { setLastUsed: true });
  console.log(C.dim(`\nSaved ${def.id}/${model} — testing connection...`));

  try {
    const p = resolveProvider({ providerId: def.id });
    const { chatOnce } = await import("./providers/index.ts");
    const r = await chatOnce(p, { messages: [{ role: "user", content: "Reply with exactly: OK" }], tools: [], maxTokens: 16 });
    console.log(C.green(`Connected! Model says: ${(r.content ?? "").trim().slice(0, 80) || "(empty)"}`));
    console.log(C.dim(`Default provider is now ${def.id}. Run 'brosai' to start.`));
  } catch (e) {
    console.log(C.yellow(`Saved, but test failed: ${e instanceof Error ? e.message : String(e)}`));
    console.log(C.dim("You can still try: brosai -p " + def.id + ' "your task"'));
  }
}

/* Keychain backends for `brosai auth <provider> --keychain`. The key never
 * touches config.json — only a lookup command is stored (apiKeyCmd). */

export function keychainStore(providerId: string, apiKey: string): { ok: boolean; lookupCmd?: string; error?: string } {
  const isWin = process.platform === "win32";
  const has = (cmd: string, args: string[] = ["--version"]) => { try { execFileSync(cmd, args, { stdio: "ignore", timeout: 4000 }); return true; } catch { return false; } };
  try {
    if (!isWin && has("secret-tool")) {
      execFileSync("secret-tool", ["store", "--label", `BrosAI ${providerId}`, "service", "brosai", "provider", providerId], { input: apiKey, stdio: ["pipe", "ignore", "ignore"], timeout: 5000 });
      return { ok: true, lookupCmd: `secret-tool lookup service brosai provider ${providerId}` };
    }
    if (process.platform === "darwin" && has("security", ["help"])) {
      execFileSync("security", ["add-generic-password", "-U", "-s", `brosai-${providerId}`, "-a", "brosai", "-w", apiKey], { stdio: "ignore", timeout: 5000 });
      return { ok: true, lookupCmd: `security find-generic-password -s brosai-${providerId} -a brosai -w` };
    }
    if (has("pass", ["--version"])) {
      execFileSync("pass", ["insert", "-f", "-m", `brosai/${providerId}`], { input: apiKey + "\n", stdio: ["pipe", "ignore", "ignore"], timeout: 8000 });
      return { ok: true, lookupCmd: `pass show brosai/${providerId} | head -1` };
    }
    return { ok: false, error: isWin
      ? "no supported keychain CLI found on Windows — install 'pass' (GPG) or use: brosai auth <provider> --cmd \"<command that prints the key>\""
      : "no keychain CLI found (install libsecret 'secret-tool', or use --cmd)" };
  } catch (e) {
    return { ok: false, error: `keychain store failed: ${e instanceof Error ? e.message : e}` };
  }
}


export async function authCmd(providerId: string | undefined, key: string | undefined, rest: string[] = []): Promise<void> {
  // Flags may appear where the key would be: `brosai auth openrouter --keychain`.
  if (key?.startsWith("--")) { rest = [key, ...rest]; key = undefined; }
  if (providerId === "github" && !key) { await githubAuthFlow(); return; }
  if (!providerId) {
    console.log("Usage: brosai auth <provider> [api-key] [--keychain|--cmd <command>|--clear-keycmd]");
    console.log("Providers:", PROVIDERS.map((p) => p.id).join(", "));
    process.exit(2);
  }
  if (!getProvider(providerId)) { console.error(C.red(`Unknown provider: ${providerId}`)); process.exit(2); }

  // --cmd "<shell command>": key comes from an external secret store at runtime.
  const cmdIdx = rest.indexOf("--cmd");
  if (cmdIdx >= 0) {
    const lookupCmd = (rest[cmdIdx + 1] ?? "").trim();
    if (!lookupCmd) { console.error(C.red("--cmd needs a command, e.g. --cmd \"secret-tool lookup service x\"")); process.exit(2); }
    if (!execApiKeyCmd(lookupCmd)) { console.error(C.red("command produced no output — check it prints the key to stdout")); process.exit(2); }
    const cfg = readConfig();
    const merged = { ...(cfg.providers[providerId]?.settings ?? {}) };
    delete merged.apiKey;
    merged.apiKeyCmd = lookupCmd;
    saveProviderSettings(providerId, merged, { setLastUsed: false });
    console.log(C.green(`apiKeyCmd saved for ${providerId} (verified, plaintext key removed)`));
    return;
  }
  if (rest.includes("--clear-keycmd")) {
    const cfg = readConfig();
    const merged = { ...(cfg.providers[providerId]?.settings ?? {}) };
    delete merged.apiKeyCmd;
    saveProviderSettings(providerId, merged, { setLastUsed: false });
    console.log(C.green(`apiKeyCmd cleared for ${providerId}`));
    return;
  }

  // --keychain: store the key in the OS keychain / pass, keep only a lookup cmd.
  if (rest.includes("--keychain")) {
    const apiKey = key ?? (await promptHidden(`API key for ${providerId}: `));
    if (!apiKey?.trim()) { console.error(C.red("Empty key")); process.exit(2); }
    const r = keychainStore(providerId, apiKey.trim());
    if (!r.ok) { console.error(C.red(r.error ?? "keychain store failed")); process.exit(2); }
    const cfg = readConfig();
    const merged = { ...(cfg.providers[providerId]?.settings ?? {}) };
    delete merged.apiKey;
    merged.apiKeyCmd = r.lookupCmd!;
    saveProviderSettings(providerId, merged, { setLastUsed: false });
    console.log(C.green(`Key stored in OS keychain for ${providerId}; config keeps only the lookup command`));
    return;
  }

  const apiKey = key ?? (await promptHidden(`API key for ${providerId}: `));
  if (!apiKey?.trim()) { console.error(C.red("Empty key")); process.exit(2); }
  storeKey(providerId, apiKey.trim());
  console.log(C.green(`Saved key for ${providerId} -> ~/.brosai/config.json (0600)`));
}


export function skillsCmd(args: string[]): void {
  const cwd = process.cwd();
  const sub = args[0];
  if (sub === "add") {
    const name = args[1];
    const file = args[2];
    const project = args.includes("--project");
    if (!name || !file) { console.error(C.red("Usage: brosai skills add <name> <file.md> [--project]")); process.exit(2); }
    let content: string;
    try { content = readFileSync(resolve(file), "utf8"); }
    catch { console.error(C.red(`cannot read ${file}`)); process.exit(1); }
    try {
      const info = saveSkill(cwd, name, content, project ? "project" : "global");
      console.log(C.green(`skill "${info.name}" installed (${info.scope}) -> ${info.path}`));
      console.log(C.dim("Loaded into the system prompt on the next brosai run."));
    } catch (e) { console.error(C.red(`error: ${e instanceof Error ? e.message : String(e)}`)); process.exit(1); }
    return;
  }
  if (sub === "rm" || sub === "remove") {
    const name = args[1];
    if (!name) { console.error(C.red("Usage: brosai skills rm <name>")); process.exit(2); }
    if (removeSkill(cwd, name)) console.log(C.green(`removed skill "${name}"`));
    else { console.error(C.red(`no skill named "${name}"`)); process.exit(1); }
    return;
  }
  if (sub === "show") {
    const name = args[1];
    if (!name) { console.error(C.red("Usage: brosai skills show <name>")); process.exit(2); }
    const sk = getSkill(cwd, name);
    if (!sk) { console.error(C.red(`no skill named "${name}"`)); process.exit(1); }
    console.log(readSkillFile(sk.path));
    return;
  }
  const skills = listSkills(cwd);
  if (!skills.length) {
    console.log("No skills installed.");
    console.log(C.dim(`Global dir:   ${globalSkillsDir()}`));
    console.log(C.dim(`Project dir:  ${projectSkillsDir(cwd)}`));
    console.log(C.dim("Add one: brosai skills add <name> <file.md> [--project]"));
    return;
  }
  console.log(C.bold("Skills:\n"));
  for (const sk of skills) {
    const tag = sk.scope === "project" ? C.cyan("project") : C.dim("global");
    console.log(`  ${C.bold(sk.name.padEnd(20))} ${tag}  ${sk.description || C.dim("(no description)")}`);
  }
  console.log(C.dim(`\n${skills.length} skill(s). Global: ${globalSkillsDir()}  Project: ${projectSkillsDir(cwd)}`));
}

/* ---------------- backup / uninstall ---------------- */

/** `brosai backup [out.tar.gz]` — archive ~/.brosai (+ ~/.brosai-tenants,
 *  ~/.brosai-public when present) excluding checkpoint repos and logs. */

export async function backupCmd(args: string[]): Promise<void> {
  const { homeDir } = await import("./config.ts");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const home = homeDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const out = args.find((a) => !a.startsWith("-")) ?? join(home, `brosai-backup-${stamp}.tar.gz`);
  const members = [".brosai", ".brosai-tenants", ".brosai-public"].filter((m) => {
    try { return statSync(join(home, m)).isDirectory(); } catch { return false; }
  });
  if (!members.length) { console.error(C.red("nothing to back up — no BrosAI data dirs found")); process.exit(1); }
  // checkpoints can be tens of GB; logs are regenerable. Everything else
  // (config, sessions, memory, skills, accounts, BYOK ciphertext) is kept.
  const excludes = [".brosai/checkpoints", ".brosai/logs", ".brosai-public/logs"];
  const tarArgs = ["--force-local", "-czf", out, "-C", home, ...excludes.flatMap((e) => ["--exclude", e]), ...members];
  try {
    await run("tar", tarArgs, { timeout: 300_000 });
  } catch (e) {
    console.error(C.red(`backup failed: ${e instanceof Error ? e.message : String(e)}`));
    console.error(C.dim("tar is required (built into Windows 10+, macOS, and all Linux distros)"));
    process.exit(1);
  }
  let size = 0;
  try { size = statSync(out).size; } catch {}
  console.log(C.green(`backup written: ${out} (${(size / 1048576).toFixed(1)} MB)`));
  console.log(C.dim(`contains: ${members.join(", ")} (checkpoints and logs excluded)`));
}

/** `brosai uninstall [--purge]` — remove the binary + PATH entry. Keeps
 *  ~/.brosai data unless --purge is passed (then asks for confirmation). */

export async function uninstallCmd(args: string[]): Promise<void> {
  const purge = args.includes("--purge");
  const exe = process.execPath;
  const installDir = exe.replace(/[\\/][^\\/]+$/, "");
  const isWin = process.platform === "win32";
  console.log(C.bold("BrosAI uninstall"));
  console.log(`  binary:   ${exe}`);
  console.log(`  data:     ${brosDir()}${purge ? "  (WILL BE DELETED)" : "  (kept — use --purge to remove)"}`);
  if (purge) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ans = await new Promise<string>((res) => rl.question(C.yellow("Type 'yes' to permanently delete all BrosAI data: "), res));
    rl.close();
    if (ans.trim().toLowerCase() !== "yes") { console.log("aborted — nothing deleted"); return; }
  }

  // Remove the install dir from the user PATH.
  if (isWin) {
    try {
      const ps = `$p=[Environment]::GetEnvironmentVariable('Path','User'); $i='${installDir.replace(/'/g, "''")}'; $n=@(($p -split ';') | Where-Object {$_ -and ($_ -ne $i) -and ($_ -ne ($i + '\\'))}) -join ';'; [Environment]::SetEnvironmentVariable('Path',$n,'User')`;
      execFileSync("powershell", ["-NoProfile", "-Command", ps], { stdio: "ignore" });
      console.log(C.dim("removed install dir from user PATH"));
    } catch { console.log(C.dim("could not update user PATH — remove it manually in System settings")); }
    // The running exe can't be deleted on Windows — schedule removal after exit.
    const cmd = `ping 127.0.0.1 -n 3 >nul & rmdir /s /q "${installDir}"`;
    spawn("cmd.exe", ["/c", cmd], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    console.log(C.green(`uninstalled — ${installDir} will be removed in ~2s`));
  } else {
    try {
      const { rmSync, existsSync } = await import("node:fs");
      if (existsSync(exe)) rmSync(exe, { force: true });
      console.log(C.green(`removed ${exe}`));
      console.log(C.dim(`If ~/.local/bin is still on your PATH you may also remove the shell rc line the installer printed.`));
    } catch (e) { console.error(C.red(`could not remove binary: ${e instanceof Error ? e.message : String(e)}`)); }
  }

  if (purge) {
    const { rmSync, existsSync } = await import("node:fs");
    const { homeDir } = await import("./config.ts");
    const home = homeDir();
    for (const d of [".brosai", ".brosai-tenants", ".brosai-public"]) {
      const p = join(home, d);
      if (existsSync(p)) { rmSync(p, { recursive: true, force: true }); console.log(C.dim(`deleted ${p}`)); }
    }
  }
  console.log(C.green("done."));
  process.exit(0);
}


export async function telegramCmd(args: string[]): Promise<void> {
  const { opts, positional } = parseArgs(args);
  const sub = positional[0] ?? "start";

  if (sub === "setup") {
    let token = (positional[1] ?? process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
    if (!token) {
      if (!process.stdin.isTTY) { console.error(C.red("No token. Usage: brosai telegram setup <bot-token>")); process.exit(2); }
      console.log("1. In Telegram open @BotFather and send /newbot\n2. Copy the token it gives you\n");
      token = (await promptHidden("Bot token (hidden): ")).trim();
    }
    if (!token) { console.error(C.red("Empty token")); process.exit(2); }
    let me;
    try { me = await verifyToken(token); }
    catch (e) { console.error(C.red(`error: ${e instanceof Error ? e.message : String(e)}`)); process.exit(1); }
    console.log(C.green(`bot found: @${me.username}`));
    let paired;
    try {
      paired = await pairChat(token, (code) => {
        console.log(`\nNow open https://t.me/${me.username} in Telegram and send this message:\n\n  ${C.bold(`/start ${code}`)}\n`);
        console.log(C.dim("Waiting up to 5 minutes (Ctrl+C to cancel)..."));
      });
    } catch (e) { console.error(C.red(`error: ${e instanceof Error ? e.message : String(e)}`)); process.exit(1); }
    saveTelegramConfig({ botToken: token, chatId: paired.chatId, username: me.username });
    await sendText({ token }, paired.chatId, "BrosAi is connected. Run `brosai telegram` on your computer to chat with the agent from here.").catch(() => {});
    console.log(C.green(`paired with ${paired.name} (chat ${paired.chatId}). Saved to config (0600).`));
    console.log(C.dim("Agent tools telegram_send / telegram_send_file are now enabled. Start bot mode with: brosai telegram"));
    return;
  }

  if (sub === "status") {
    const s = telegramSettings();
    if (!s) { console.log("Telegram: not configured. Run: brosai telegram setup"); return; }
    console.log(`Telegram: token ...${s.token.slice(-4)}  chat: ${s.chatId ?? "not paired"}`);
    return;
  }
  if (sub === "logout") { clearTelegramConfig(); console.log(C.green("Telegram config removed (revoke the token in @BotFather to be thorough).")); return; }
  if (sub === "test") {
    const s = telegramSettings();
    if (!s?.chatId) { console.error(C.red("Not set up. Run: brosai telegram setup")); process.exit(1); }
    await sendText(s, s.chatId, "Test message from brosai").then(() => console.log(C.green("sent"))).catch((e) => { console.error(C.red(e.message)); process.exit(1); });
    return;
  }
  if (sub !== "start") { console.error(C.red(`Unknown telegram command: ${sub}`)); process.exit(2); }

  const s = telegramSettings();
  if (!s?.chatId) { console.error(C.red("Telegram is not set up. Run: brosai telegram setup")); process.exit(1); }
  let provider: ResolvedProvider;
  try { provider = resolveProvider({ providerId: opts.provider, model: opts.model, baseUrl: opts.baseUrl, apiKey: opts.apiKey }); }
  catch (e) { console.error(C.red(`error: ${e instanceof Error ? e.message : String(e)}`)); process.exit(1); }
  syncContextWindow(opts, provider);
  startMemoryGitSync();
  let mcp = await connectMcpServers((m) => console.error(C.dim(`warn: ${m}`)));
  const tgToolDefs = telegramToolDefs();
  const session: SessionState = {
    provider, cwd: opts.cwd, mode: opts.mode, history: [], usage: { input: 0, output: 0 }, costUsd: null, steps: 0,
    approveState: { all: false, approved: new Set() }, todos: [], mcpDefs: [...mcp.toolDefs, ...tgToolDefs],
  };
  const reconnectMcp = async () => {
    const r = await mcp.sync(); // only changed servers reconnect; the rest keep running
    session.mcpDefs = [...mcp.toolDefs, ...tgToolDefs];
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
    if (saved) { session.history = saved.history; session.sessionFile = opts.resume ?? listSessions()[0]?.file; session.loadedTools = saved.loadedTools?.length ? new Set(saved.loadedTools) : undefined; console.log(C.dim(`resumed session (${saved.history.length} messages)`)); }
  }
  if (opts.yes) console.error(C.red("WARNING: --yes in Telegram mode lets anyone with access to your Telegram account run shell commands here without approval."));
  const ac = new AbortController();
  process.on("SIGINT", () => ac.abort());
  console.log(C.dim(`${C.bold("BrosAi")} telegram bot - ${provider.def.name}/${provider.model} mode=${opts.mode} cwd=${opts.cwd} - Ctrl+C to stop`));
  try {
    await runTelegramBot({ session, yes: opts.yes, maxSteps: opts.maxSteps, contextWindow: opts.contextWindow, noCheckpoint: opts.noCheckpoint, log: (m) => console.log(C.dim(m)), signal: ac.signal });
  } catch (e) {
    console.error(C.red(`error: ${e instanceof Error ? e.message : String(e)}`));
    process.exitCode = 1;
  } finally {
    mcp.close();
  }
}

