import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function homeDir(): string {
  return process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || homedir();
}

/** Root config dir: $BROS_DIR or ~/.brosai */
export function brosDir(): string {
  const override = process.env.BROS_DIR?.trim();
  return override ? resolve(override) : join(homeDir(), ".brosai");
}

export function configPath(): string {
  const override = process.env.BROS_CONFIG_PATH?.trim();
  return override ? resolve(override) : join(brosDir(), "config.json");
}

export interface ProviderSettings {
  apiKey?: string;
  /** Shell command that prints the API key to stdout — for OS keychain / secret-store
   *  backends (secret-tool, security, op, bw, pass…). Takes precedence over apiKey. */
  apiKeyCmd?: string;
  model?: string;
  baseUrl?: string;
  /** Display-name override, e.g. "Colibri" for a custom endpoint. */
  name?: string;
  /** Cheaper/faster model used for side work (compaction summaries, read-only sub-agents). */
  fastModel?: string;
  /** Model context window in tokens; overrides the built-in guess for compaction thresholds. */
  contextWindow?: number;
  /** Last model list fetched from the provider's /models endpoint, kept so the
   *  dashboard can repopulate its model dropdown without refetching. */
  models?: string[];
}

export interface BrosConfig {
  version: 1;
  lastUsedProvider?: string;
  providers: Record<string, { settings: ProviderSettings; updatedAt: string }>;
  /** Persistent memory (src/memory.ts): disable injection, set whose user memory this install uses,
   *  or gitRemote to sync the memory folder across machines. */
  memory?: { enabled?: boolean; user?: string; gitRemote?: string };
  allowedCommands?: string[];
  telegram?: { botToken?: string; chatId?: number; username?: string };
  usage?: { input: number; output: number; costUsd: number; updatedAt: string };
  mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string>; disabled?: boolean; trusted?: boolean; manual?: boolean }>;
  updateCheck?: { lastCheck: string; latest?: string };
  security?: { mode?: string };
  /** Last workspace chosen in the dashboard; new sessions start here. */
  workspace?: string;
}

export function emptyConfig(): BrosConfig {
  return { version: 1, providers: {} };
}

export function ensureBrosDir(): void {
  const dir = brosDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch {}
}

/** Thrown when config.json exists but cannot be parsed: callers must not overwrite it with defaults. */
export class ConfigCorruptError extends Error {}

export function readConfig(): BrosConfig {
  const p = configPath();
  if (!existsSync(p)) return emptyConfig();
  let raw: any;
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    backupCorrupt(p);
    throw new ConfigCorruptError(`${p} is not valid JSON (${e instanceof Error ? e.message : e}). A backup copy was kept as ${p}.corrupt; fix the file or delete it to start fresh.`);
  }
  if (raw?.version !== 1 || typeof raw.providers !== "object" || raw.providers === null) {
    backupCorrupt(p);
    throw new ConfigCorruptError(`${p} has an unexpected format. A backup copy was kept as ${p}.corrupt; fix the file or delete it to start fresh.`);
  }
  return raw as BrosConfig;
}

function backupCorrupt(p: string): void {
  try { if (!existsSync(`${p}.corrupt`)) copyFileSync(p, `${p}.corrupt`); } catch {}
}

/**
 * "standard" (default): command approvals, allowlists and read-only heuristics
 * gate every tool action. "trusted": the operator asserts they know what they
 * are running — approvals auto-pass. Set via BROSAI_SECURITY=trusted or
 * config.json "security": {"mode":"trusted"}. Env wins over config.
 * Run-log redaction and web auth stay on in both modes.
 */
export function securityMode(): "standard" | "trusted" {
  const env = process.env.BROS_SECURITY;
  if (env) return env.toLowerCase() === "trusted" ? "trusted" : "standard";
  try {
    return readConfig().security?.mode === "trusted" ? "trusted" : "standard";
  } catch {
    return "standard"; // corrupt config must never silently relax security
  }
}

/** Atomic write with 0600 perms. */
export function writeConfig(cfg: BrosConfig): void {
  ensureBrosDir();
  const p = configPath();
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, p);
}

export function recordUsage(input: number, output: number, costUsd: number | null): void {
  let cfg: BrosConfig;
  try { cfg = readConfig(); } catch { return; } // usage stats are best-effort; never touch a corrupt config
  const u = cfg.usage ?? { input: 0, output: 0, costUsd: 0, updatedAt: "" };
  u.input += input;
  u.output += output;
  u.costUsd += costUsd ?? 0;
  u.updatedAt = new Date().toISOString();
  cfg.usage = u;
  writeConfig(cfg);
}

export function setLastUsedProvider(providerId: string): void {
  const cfg = readConfig();
  cfg.lastUsedProvider = providerId;
  writeConfig(cfg);
}

export function lifetimeUsage(): { input: number; output: number; costUsd: number } | null {
  return readConfig().usage ?? null;
}

export function saveProviderSettings(
  providerId: string,
  settings: ProviderSettings,
  opts: { setLastUsed?: boolean } = {},
): BrosConfig {
  const cfg = readConfig();
  cfg.providers[providerId] = {
    settings,
    updatedAt: new Date().toISOString(),
  };
  if (opts.setLastUsed !== false) cfg.lastUsedProvider = providerId;
  writeConfig(cfg);
  return cfg;
}
