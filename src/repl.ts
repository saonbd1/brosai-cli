import { createInterface } from "node:readline";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { C, parseArgs, promptHidden, pickFromList, keyStatus, imageDataUrl, ask, setActiveRepl, getActiveRepl, usage, type CliOpts } from "./ui.ts";
import { runTurn, syncContextWindow, type Session } from "./session-ui.ts";
import { SYSTEM_PROMPT, loadContextFiles } from "./prompt.ts";
import { loadMemoryPrompt, memorySummary, resolveUserId } from "./memory.ts";
import { isProviderConfigured, resolveProvider, storeKey, getProvider, PROVIDERS, type ResolvedProvider } from "./secrets.ts";
import { brosDir, readConfig, writeConfig, saveProviderSettings, setLastUsedProvider, lifetimeUsage, securityMode } from "./config.ts";
import { formatCost } from "./pricing.ts";
import { VERSION } from "./update.ts";
import { compactHistory, estimateTokens } from "./compact.ts";
import { saveSession, loadSession, listSessions, deleteSession as deleteSessionFile } from "./session.ts";
import { undoCheckpoint, listCheckpoints, workspaceDiff } from "./checkpoint.ts";
import { isAllowlisted, isReadOnlyCommand, addAllowedCommand, removeAllowedCommand, allowedCommands } from "./allow.ts";
import { cachedContextWindow, guessContextWindow, warmContextWindow } from "./modelctx.ts";
import { runRuntimeTurn, sideProvider, PLAN_PROMPT, MCP_LAZY_MIN_TOOLS } from "./runtime.ts";
import { listSkills, getSkill, saveSkill, removeSkill, readSkillFile, projectSkillsDir, globalSkillsDir } from "./skills.ts";
import { panel, kvCard } from "./tui.ts";
import { fetchModelList } from "./commands.ts";
import type { ToolContext, ToolDef } from "./tools/index.ts";

export const SLASH_COMMANDS = ["/cd", "/provider", "/providers", "/model", "/mode", "/image", "/clear", "/cost", "/diff", "/undo", "/checkpoints", "/allow", "/memory", "/sessions", "/resume", "/export", "/status", "/state", "/context", "/ctx", "/compact", "/doctor", "/help", "/exit", "/quit"];

export function makeCompleter(getProviderId: () => string, getCwd: () => string) {
  return (line: string): [string[], string] => {
    if (!line.startsWith("/")) return [[], line];
    const parts = line.split(" ");
    const head = parts[0];
    const argPrefix = parts.length > 1 ? parts[parts.length - 1] : "";
    let candidates: string[] = [];
    if (parts.length === 1 || (parts.length === 2 && line.endsWith(" "))) {
      candidates = SLASH_COMMANDS;
    } else if (head === "/provider" || head === "/providers") {
      candidates = PROVIDERS.map((p) => p.id);
    } else if (head === "/model") {
      candidates = getProvider(getProviderId())?.models ?? [];
    } else if (head === "/mode") {
      candidates = ["act", "plan"];
    } else if (head === "/undo") {
      candidates = ["1", "2", "3"];
    } else if (head === "/cd" || head === "/resume") {
      try {
        const dir = head === "/cd" ? getCwd() : brosDir();
        candidates = readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory() || (head === "/resume" && e.isFile() && e.name.endsWith(".json")))
          .map((e) => e.name + (e.isDirectory() ? "/" : ""));
      } catch {}
    } else if (head === "/image") {
      try {
        candidates = readdirSync(getCwd(), { withFileTypes: true })
          .filter((e) => e.isFile() && /\.(png|jpe?g|gif|webp|bmp)$/i.test(e.name))
          .map((e) => e.name);
      } catch {}
    } else if (head === "/allow") {
      candidates = parts.length === 2 ? ["add", "rm"] : [];
    }
    const hits = candidates.filter((c) => c.startsWith(argPrefix));
    const completions = hits.map((h) => (parts.length > 1 ? parts.slice(0, -1).concat(h).join(" ") : h));
    return [completions, completions.length === 1 ? completions[0] : line];
  };
}

const MEDIA_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "ico", "html", "htm", "pdf", "md", "markdown", "txt", "rtf", "csv", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp"]);
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", ".cache", ".turbo", "vendor", "target", "__pycache__", ".venv", "venv", ".idea", ".vscode", "out", "coverage"]);

export function fmtFileSize(n: number): string {
  return n >= 1048576 ? (n / 1048576).toFixed(1) + "M" : n >= 1024 ? (n / 1024).toFixed(1) + "K" : n + "B";
}

export function listMediaFiles(cwd: string): { p: string; s: number; m: number }[] {
  const out: { p: string; s: number; m: number }[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 10 || out.length >= 5000) return;
    let ents: import("node:fs").Dirent[];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (out.length >= 5000) return;
      const abs = join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".git")) walk(abs, depth + 1); continue; }
      if (!e.isFile()) continue;
      const ext = e.name.includes(".") ? e.name.split(".").pop()!.toLowerCase() : "";
      if (!MEDIA_EXT.has(ext)) continue;
      try { const st = statSync(abs); out.push({ p: relative(cwd, abs).split(sep).join("/"), s: st.size, m: Math.round(st.mtimeMs) }); } catch {}
    }
  };
  walk(cwd, 0);
  out.sort((a, b) => b.m - a.m);
  return out;
}


export async function repl(session: Session, opts: CliOpts): Promise<void> {
  // One-shot -i/--image flags become pending attachments for the first prompt.
  if (opts.images?.length) { session.pendingImages = [...(session.pendingImages ?? []), ...opts.images]; opts.images = undefined; }
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: C.green("brosai> "), completer: makeCompleter(() => session.provider.def.id, () => opts.cwd) });
  setActiveRepl(rl);
  // Ghost-text placeholder: shows "write your query…" after the prompt while
  // the line is empty, erased on the first keystroke. readline has no native
  // placeholder API, so hook _writeToOutput: erase stale ghost, write, re-add.
  const GHOST = "write your query…";
  const ghostLen = [...GHOST].length;
  let ghostShown = false;
  let busy = false; // true while a turn is running — keeps the ghost off the screen
  const eraseGhost = () => {
    if (!ghostShown) return;
    process.stdout.write(`\x1b[${ghostLen}D\x1b[${ghostLen}X`);
    ghostShown = false;
  };
  const baseWrite = (rl as any)._writeToOutput.bind(rl);
  (rl as any)._writeToOutput = function (s: string) {
    eraseGhost();
    baseWrite(s);
    // Show the ghost only when the user is idle at an empty line. readline
    // re-renders the line (e.g. after Ctrl+C resets it) without us asking,
    // so keying off rl.line alone would resurrect the ghost mid-edit.
    if (!(rl as unknown as { closed?: boolean }).closed && rl.line === "" && process.stdout.isTTY && !busy) {
      process.stdout.write(C.dim(GHOST));
      process.stdout.write(`\x1b[${ghostLen}D`);
      ghostShown = true;
    }
  };
  const reprompt = () => { if (!(rl as unknown as { closed?: boolean }).closed) rl.prompt(); };
  const frameInput = () => {
    if (process.stdout.isTTY && !(rl as unknown as { closed?: boolean }).closed) {
      eraseGhost();
      process.stdout.write("\x1b[2m─".repeat(Math.min(40, (process.stdout.columns || 80) - 2)) + "\x1b[0m\n");
    }
  };
  const statusLine = () => {
    const histTok = estimateTokens(session.history);
    const ctx = opts.contextWindow > 0
      ? `ctx ~${(histTok / 1000).toFixed(1)}k/${(opts.contextWindow / 1000).toFixed(0)}k (${Math.min(999, Math.round((histTok / opts.contextWindow) * 100))}%)`
      : "ctx —";
    return C.dim(`· ${session.provider.model} · ${opts.mode} · ${ctx} · ${formatCost(session.costUsd)} · ${session.steps} steps · ${session.pendingImages?.length ? session.pendingImages.length + " image(s) pending · " : ""}${opts.cwd}`);
  };
  const resumeSession = async (file: string) => {
    const saved = loadSession(file);
    if (!saved) { console.log(C.red(`session not found: ${file}`)); return; }
    session.history = saved.history;
    session.sessionFile = file;
    session.todos = [];
    session.loadedTools = saved.loadedTools?.length ? new Set(saved.loadedTools) : undefined;
    if (!saved.provider || saved.provider === session.provider.def.id) {
      try { session.provider = { ...session.provider, model: saved.model }; syncContextWindow(opts, session.provider); } catch {}
    }
    console.log(C.green(`resumed ${file} — ${saved.history.length} messages`));
  };
  if (process.stdout.isTTY) {
    console.log(kvCard(`brosai ${VERSION}`, [
      ["provider", `${session.provider.def.name} / ${session.provider.model}`],
      ["mode", opts.mode],
      ["workspace", opts.cwd],
      ["context", `${Math.round((estimateTokens(session.history) / 1000) * 10) / 10}k / ${(opts.contextWindow / 1000).toFixed(0)}k`],
    ], { color: "cyan" }));
    console.log(C.dim("/help for commands · /exit to quit"));
  }

  type Picker = { title: string; options: string[]; allowCustom?: boolean; onPick: (sel: string) => void | Promise<void> };
  type TextAsk = { prompt: string; onAnswer: (v: string) => void | Promise<void> };
  let picker: Picker | null = null;
  let textAsk: TextAsk | null = null;

  const applyProvider = async (id: string) => {
    try {
      session.provider = resolveProvider({ providerId: id });
      syncContextWindow(opts, session.provider);
      setLastUsedProvider(id);
      console.log(C.green(`provider -> ${id} (${session.provider.def.name}, model ${session.provider.model})`));
    } catch (e) { console.log(C.red(String(e instanceof Error ? e.message : e))); }
  };

  const showModelPicker = async (providerId: string, then?: (m: string) => void | Promise<void>) => {
    const def = getProvider(providerId);
    const stored = readConfig().providers[providerId]?.settings;
    const baseUrl = stored?.baseUrl ?? def?.baseUrl;
    const fetched = baseUrl ? await fetchModelList(baseUrl) : [];
    const options = [...new Set([...(def?.models ?? []), ...fetched])];
    const cur = session.provider.def.id === providerId ? session.provider.model : stored?.model;
    const displayName = stored?.name ?? def?.name ?? providerId;
    console.log(C.bold(`\n${displayName} — select model${cur ? ` (current: ${cur})` : ""}:`));
    options.slice(0, 30).forEach((m, i) => console.log(`  ${i + 1}) ${m}`));
    if (options.length > 30) console.log(C.dim(`  ... and ${options.length - 30} more`));
    if (!options.length) console.log(C.dim("  (none discovered — type a model name)"));
    picker = {
      title: "model",
      options,
      allowCustom: true,
      onPick: async (m) => {
        const merged = { ...readConfig().providers[providerId]?.settings, model: m };
        saveProviderSettings(providerId, merged, { setLastUsed: false });
        if (session.provider.def.id === providerId) { session.provider = { ...session.provider, model: m }; syncContextWindow(opts, session.provider); }
        console.log(C.green(`model -> ${m}`));
        if (then) await then(m);
      },
    };
  };

  const askText = (prompt: string, onAnswer: (v: string) => void | Promise<void>) => {
    console.log(C.bold(`? ${prompt}`));
    textAsk = { prompt, onAnswer };
  };

  const configureCustom = async () => {
    const stored = readConfig().providers.custom?.settings;
    const afterUrl = async (baseUrl: string, name: string) => {
      saveProviderSettings("custom", { ...stored, baseUrl, name }, { setLastUsed: false });
      const pickModel = () => showModelPicker("custom", () => applyProvider("custom"));
      if (!stored?.apiKey && !process.env.BROSAI_API_KEY) {
        askText("API key (leave empty if the endpoint needs none): ", async (k) => {
          if (k.trim()) { storeKey("custom", k.trim()); console.log(C.green("key saved")); }
          await pickModel();
        });
      } else await pickModel();
    };
    askText(`Base URL [${stored?.baseUrl ?? "http://localhost:8000/v1"}]: `, (v) => {
      const baseUrl = (v.trim() || stored?.baseUrl || "http://localhost:8000/v1").replace(/\/+$/, "");
      askText(`Display name [${stored?.name ?? "Custom"}]: `, (nv) =>
        afterUrl(baseUrl, nv.trim() || stored?.name || "Custom"));
    });
  };

  const selectProvider = async (id: string) => {
    if (!getProvider(id)) { console.log(C.red(`unknown provider: ${id}`)); return; }
    if (id === "custom") {
      const stored = readConfig().providers.custom?.settings;
      if (!stored?.baseUrl || !stored?.model) { await configureCustom(); return; }
    }
    await applyProvider(id);
  };

  const showProviderPicker = () => {
    const cur = session.provider.def.id;
    console.log(C.bold("\nProviders:"));
    PROVIDERS.forEach((p, i) => {
      const mark = p.id === cur ? C.cyan(" <- current") : "";
      const name = readConfig().providers[p.id]?.settings?.name ?? p.name;
      console.log(`  ${i + 1}) ${p.id.padEnd(12)} ${name.padEnd(26)} key: ${keyStatus(p.id)}${mark}`);
    });
    console.log(C.dim("Enter a number or provider id. 'custom' = any OpenAI-compatible endpoint."));
    picker = { title: "provider", options: PROVIDERS.map((p) => p.id), allowCustom: false, onPick: async (id) => { await selectProvider(id); console.log(statusLine()); } };
  };

  // Ctrl+C while idle: readline resets the line itself and re-emits the
  // prompt via _writeToOutput (ghost logic above re-adds the placeholder).
  reprompt();
  for await (const line of rl) {
    const input = line.trim();
    if (!input) { reprompt(); continue; }
    if (textAsk) {
      const t: TextAsk = textAsk; textAsk = null;
      await t.onAnswer(input);
      reprompt(); continue;
    }
    if (picker) {
      const p = picker; picker = null;
      const n = Number(input);
      let sel = "";
      if (Number.isInteger(n) && n >= 1 && n <= p.options.length) sel = p.options[n - 1];
      else sel = p.options.find((o) => o === input || o.startsWith(input)) ?? (p.allowCustom ? input : "");
      if (sel) await p.onPick(sel);
      else console.log(C.dim("(cancelled)"));
      reprompt(); continue;
    }
    if (input === "/exit" || input === "/quit") break;
    if (input === "/cd" || input.startsWith("/cd ")) {
      const target = input.split(/\s+/).slice(1).join(" ").trim();
      if (!target) { console.log(C.dim(`cwd: ${opts.cwd}`)); reprompt(); continue; }
      const abs = resolve(opts.cwd, target);
      try {
        if (!statSync(abs).isDirectory()) throw new Error("not a directory");
        opts.cwd = abs; session.cwd = abs;
        try { const c = readConfig(); c.workspace = abs; writeConfig(c); } catch {}
        console.log(C.green(`cwd -> ${abs}`));
      } catch { console.log(C.red(`no such directory: ${target}`)); }
      reprompt(); continue;
    }
    if (input === "/clear") { session.history = []; session.mcpActivated = new Set(); console.log(C.dim("history cleared")); reprompt(); continue; }
    if (input === "/cost") {
      const life = lifetimeUsage();
      console.log(C.bold(" cost"));
      console.log(`  session : ${session.steps} steps · ${session.usage.input} in / ${session.usage.output} out · est ${formatCost(session.costUsd)}`);
      if (life) console.log(`  lifetime: ${life.input} in / ${life.output} out · est ${formatCost(life.costUsd)}`);
      reprompt(); continue;
    }
    if (input === "/provider" || input === "/providers" || input.startsWith("/provider ") || input.startsWith("/providers ")) {
      const id = input.split(/\s+/)[1];
      if (!id) { showProviderPicker(); reprompt(); continue; }
      await selectProvider(id);
      console.log(statusLine());
      reprompt(); continue;
    }
    if (input === "/model" || input.startsWith("/model ")) {
      const m = input.split(/\s+/)[1];
      if (!m) { await showModelPicker(session.provider.def.id); reprompt(); continue; }
      session.provider = { ...session.provider, model: m }; syncContextWindow(opts, session.provider);
      saveProviderSettings(session.provider.def.id, { ...readConfig().providers[session.provider.def.id]?.settings, model: m }, { setLastUsed: false });
      console.log(C.green(`model -> ${m}`));
      console.log(statusLine());
      reprompt(); continue;
    }
    if (input === "/files" || input.startsWith("/files ")) {
      const filt = input.split(/\s+/).slice(1).join(" ").toLowerCase();
      const all = listMediaFiles(opts.cwd);
      const shown = (filt ? all.filter((f) => f.p.toLowerCase().includes(filt)) : all).slice(0, 40);
      if (!shown.length) console.log(C.dim(filt ? `no media/doc files match "${filt}"` : "no media or doc files in this workspace"));
      else {
        console.log(C.bold(` files (${all.length}${filt ? `, ${shown.length} match` : ", newest first"}):`));
        for (const f of shown) console.log(`  ${fmtFileSize(f.s).padStart(8)}  ${f.p}`);
        if (all.length > shown.length) console.log(C.dim(`  … ${all.length - shown.length} more — use /files <filter>`));
      }
      reprompt(); continue;
    }
    if (input === "/resume") {
      const list = listSessions();
      if (!list.length) { console.log(C.dim("no saved sessions")); reprompt(); continue; }
      console.log(C.bold("\nSaved sessions:"));
      list.slice(0, 10).forEach((s, i) => console.log(`  ${i + 1}) ${s.file}  ${s.updatedAt.slice(0, 19)}  ${s.provider}/${s.model}  (${s.turns} turns)`));
      if (list.length > 10) console.log(C.dim(`  … and ${list.length - 10} more`));
      picker = { title: "resume session", options: list.slice(0, 30).map((s) => s.file), allowCustom: true, onPick: resumeSession };
      reprompt(); continue;
    }
    if (input.startsWith("/resume ")) {
      await resumeSession(input.slice(8).trim());
      reprompt(); continue;
    }
    if (input === "/export" || input.startsWith("/export ")) {
      const target = input.split(/\s+/).slice(1).join(" ").trim() || `brosai-transcript-${new Date().toISOString().replace(/[:.]/g, "-")}.md`;
      try {
        const lines = [`# BrosAI transcript`, ``, `- cwd: \`${opts.cwd}\``, `- provider: ${session.provider.def.id}/${session.provider.model}`, `- exported: ${new Date().toISOString()}`, ``];
        for (const m of session.history) {
          if (m.role === "user" && m.content) lines.push(`## User`, ``, String(m.content), ``);
          else if (m.role === "assistant" && m.content) lines.push(`## Assistant`, ``, String(m.content), ``);
          else if (m.role === "tool") lines.push(`### tool: ${m.name ?? "?"}`, ``, "```", String(m.content ?? "").slice(0, 4000), "```", ``);
        }
        writeFileSync(target, lines.join("\n"), "utf8");
        console.log(C.green(`exported ${session.history.length} messages -> ${target}`));
      } catch (e) { console.log(C.red(`export failed: ${e instanceof Error ? e.message : String(e)}`)); }
      reprompt(); continue;
    }
    if (input === "/help") { usage(); reprompt(); continue; }
    if (input === "/undo" || input.startsWith("/undo ")) {
      const n = Math.max(1, Number(input.split(/\s+/)[1]) || 1);
      const cp = await undoCheckpoint(opts.cwd, n);
      console.log(cp ? C.green(`undone ${cp.label} (${cp.hash.slice(0, 7)})`) : C.yellow("no checkpoints to undo"));
      reprompt(); continue;
    }
    if (input === "/context" || input === "/ctx") {
      const sysTokens = estimateTokens([{ role: "system", content: (opts.mode === "plan" ? PLAN_PROMPT : SYSTEM_PROMPT) + loadContextFiles(opts.cwd) + loadMemoryPrompt(resolveUserId()) }]);
      const histTokens = estimateTokens(session.history);
      const total = sysTokens + histTokens;
      const pct = opts.contextWindow > 0 ? Math.min(999, Math.round((total / opts.contextWindow) * 100)) : 0;
      const filled = Math.min(30, Math.round((pct / 100) * 30));
      console.log(C.bold(" context"));
      console.log(`  system prompt : ~${sysTokens} tokens`);
      console.log(`  history       : ~${histTokens} tokens across ${session.history.length} messages`);
      console.log(`  pending images: ${session.pendingImages?.length ?? 0}`);
      console.log(`  total         : ~${total} / ${opts.contextWindow} tokens  [${"#".repeat(filled)}${"-".repeat(30 - filled)}] ${pct}%`);
      console.log(C.dim("  (/compact forces summarization; auto-compaction kicks in at 80%)"));
      reprompt(); continue;
    }
    if (input === "/compact") {
      const before = session.history.length;
      const beforeTok = estimateTokens(session.history);
      console.log(C.dim("compacting context (this calls the model)…"));
      try {
        const res = await compactHistory(sideProvider(session.provider), session.history, opts.contextWindow, true, session.provider);
        session.history = res.messages;
        const afterTok = estimateTokens(session.history);
        if (res.action === "truncated") {
          console.log(C.yellow(`summarization unavailable — hard-truncated to ${res.messages.length} messages (~${afterTok} tokens)`));
        } else {
          console.log(res.action === "summarized" || afterTok < beforeTok
            ? C.green(`context compacted: ${before} -> ${session.history.length} messages (~${beforeTok} -> ~${afterTok} tokens)`)
            : C.yellow("nothing to compact — history is already minimal"));
        }
      } catch (e) {
        console.log(C.red(`compact failed: ${e instanceof Error ? e.message : String(e)}`));
      }
      reprompt(); continue;
    }
    if (input === "/status" || input === "/state") {
      const life = lifetimeUsage();
      const cps = listCheckpoints(opts.cwd).length;
      const rows: [string, string][] = [
        ["provider", `${session.provider.def.name} (${session.provider.def.id})`],
        ["model", session.provider.model],
        ["mode", opts.mode],
        ["cwd", opts.cwd],
        ["session", `${session.sessionFile ?? "(new)"} · ${session.history.length} msgs`],
        ["steps", `${session.steps} · ${session.usage.input} in / ${session.usage.output} out · est ${formatCost(session.costUsd)}`],
      ];
      if (life) rows.push(["lifetime", `${life.input} in / ${life.output} out · est ${formatCost(life.costUsd)}`]);
      rows.push(["todos", `${session.todos.length} (${session.todos.filter((t) => t.status === "completed").length} done)`]);
      rows.push(["checkpoints", String(cps)]);
      console.log(kvCard("session status", rows, { color: "cyan" }));
      reprompt(); continue;
    }
    if (input === "/sessions") {
      const list = listSessions();
      if (!list.length) { console.log(C.dim("no saved sessions")); reprompt(); continue; }
      console.log(C.bold(`\nSaved sessions (${list.length}):`));
      for (const s of list.slice(0, 10)) console.log(`  ${s.file}  ${s.updatedAt.slice(0, 19)}  ${s.provider}/${s.model}  ${s.cwd}`);
      if (list.length > 10) console.log(C.dim(`  … and ${list.length - 10} more — /resume to pick one`));
      reprompt(); continue;
    }
    if (input === "/mode" || input.startsWith("/mode ")) {
      const m = input.split(/\s+/)[1];
      if (m === "plan" || m === "act") { opts.mode = m; console.log(C.green(`mode -> ${m}`)); }
      else console.log(`current mode: ${opts.mode} (usage: /mode act|plan)`);
      console.log(statusLine());
      reprompt(); continue;
    }
    if (input === "/allow" || input.startsWith("/allow ")) {
      const parts = input.split(/\s+/);
      const sub = parts[1];
      const pat = parts.slice(2).join(" ");
      if (sub === "add" && pat) { addAllowedCommand(pat); console.log(C.green(`allowed: ${pat}`)); }
      else if ((sub === "rm" || sub === "remove") && pat) { removeAllowedCommand(pat); console.log(C.green(`removed: ${pat}`)); }
      else {
        const list = allowedCommands();
        if (!list.length) console.log(C.dim("no allowlisted patterns (usage: /allow add <pattern>, * wildcard)"));
        else for (const p of list) console.log(`  ${p}`);
      }
      reprompt(); continue;
    }
    if (input === "/memory") {
      console.log(C.bold("\n memory"));
      console.log(memorySummary(resolveUserId()));
      console.log(C.dim("Edit or delete these .md files directly, or ask the agent to remember/forget something.\n"));
      reprompt(); continue;
    }
    if (input === "/diff") {
      const d = await workspaceDiff(opts.cwd);
      console.log(d ? `\n${d}\n` : C.yellow("no checkpoints yet — run a task first"));
      reprompt(); continue;
    }
    if (input === "/doctor" || input.startsWith("/doctor ")) {
      const { runDoctor } = await import("./doctor.ts");
      await runDoctor(input.split(/\s+/)[1] === "deep");
      reprompt(); continue;
    }
    if (input === "/checkpoints") {
      const cps = listCheckpoints(opts.cwd);
      if (!cps.length) console.log(C.dim("no checkpoints for this workspace"));
      for (const cp of cps.slice(-10).reverse()) console.log(`  ${cp.hash.slice(0, 7)}  ${cp.time}  ${cp.label.slice(0, 60)}`);
      reprompt(); continue;
    }
    if (input === "/image" || input.startsWith("/image ")) {
      const p = input.split(/\s+/).slice(1).join(" ").trim();
      if (!p) {
        const n = session.pendingImages?.length ?? 0;
        console.log(n ? C.green(`${n} image(s) attached to next message`) : C.dim("usage: /image <path> — attaches to your next message"));
      } else {
        try {
          session.pendingImages = [...(session.pendingImages ?? []), imageDataUrl(p)];
          console.log(C.green(`attached ${p} (${session.pendingImages.length} pending)`));
        } catch (e) { console.log(C.red(String(e instanceof Error ? e.message : e))); }
      }
      reprompt(); continue;
    }
    // A fresh AbortController per turn: Node's readline swallows Ctrl+C
    // (it emits SIGINT on the interface, not process), so listen there and
    // abort only the current turn — the REPL stays alive and usable.
    const turn = new AbortController();
    const onInterrupt = () => turn.abort();
    rl.on("SIGINT", onInterrupt);
    busy = true;
    try {
      const imgs = session.pendingImages?.splice(0) ?? [];
      await runTurn(session, input, opts, imgs, { signal: turn.signal });
      if (turn.signal.aborted) console.log(C.dim("  (interrupted)"));
      else { console.log(""); console.log(statusLine()); }
    } catch (e) {
      console.log("\n" + C.red(`error: ${e instanceof Error ? e.message : String(e)}`));
    } finally {
      busy = false;
      rl.removeListener("SIGINT", onInterrupt);
    }
    frameInput();
    reprompt();
  }
  rl.close();
  if (getActiveRepl() === rl) setActiveRepl(null);
}

