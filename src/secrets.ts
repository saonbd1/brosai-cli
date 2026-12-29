import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { brosDir, readConfig, saveProviderSettings, type ProviderSettings } from "./config.ts";

export type ProviderApi = "openai-compat" | "anthropic";

export interface ProviderDef {
  id: string;
  name: string;
  api: ProviderApi;
  apiKeyEnv: string[];
  baseUrl?: string;
  models: string[];
  /** Provider needs no API key (e.g. local Ollama). */
  noKey?: boolean;
}

export const PROVIDERS: ProviderDef[] = [
  { id: "anthropic", name: "Anthropic", api: "anthropic", apiKeyEnv: ["ANTHROPIC_API_KEY"], baseUrl: "https://api.anthropic.com", models: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"] },
  { id: "openai", name: "OpenAI", api: "openai-compat", apiKeyEnv: ["OPENAI_API_KEY"], baseUrl: "https://api.openai.com/v1", models: ["gpt-5", "gpt-5-mini", "gpt-4.1"] },
  { id: "openrouter", name: "OpenRouter", api: "openai-compat", apiKeyEnv: ["OPENROUTER_API_KEY"], baseUrl: "https://openrouter.ai/api/v1", models: ["anthropic/claude-sonnet-4.5", "deepseek/deepseek-v4", "openai/gpt-5"] },
  { id: "vercel-gateway", name: "Vercel AI Gateway", api: "openai-compat", apiKeyEnv: ["AI_GATEWAY_API_KEY", "VERCEL_AI_GATEWAY_API_KEY"], baseUrl: "https://ai-gateway.vercel.sh/v1", models: ["anthropic/claude-sonnet-4.5", "openai/gpt-5"] },
  { id: "deepseek", name: "DeepSeek", api: "openai-compat", apiKeyEnv: ["DEEPSEEK_API_KEY"], baseUrl: "https://api.deepseek.com/v1", models: ["deepseek-chat", "deepseek-reasoner"] },
  { id: "cerebras", name: "Cerebras", api: "openai-compat", apiKeyEnv: ["CEREBRAS_API_KEY"], baseUrl: "https://api.cerebras.ai/v1", models: ["gpt-oss-120b", "qwen-3.8-27b"] },
  { id: "groq", name: "Groq", api: "openai-compat", apiKeyEnv: ["GROQ_API_KEY"], baseUrl: "https://api.groq.com/openai/v1", models: ["llama-3.3-70b-versatile", "openai/gpt-oss-120b"] },
  { id: "ollama", name: "Ollama (local/LM Studio)", api: "openai-compat", apiKeyEnv: [], baseUrl: "http://localhost:11434/v1", models: [], noKey: true },
  { id: "custom", name: "Custom (OpenAI-compatible)", api: "openai-compat", apiKeyEnv: ["BROSAI_API_KEY", "CUSTOM_API_KEY"], models: [] },
  { id: "colibri", name: "Colibri (remote GPU)", api: "openai-compat", apiKeyEnv: [], baseUrl: "", models: [], noKey: true },
  { id: "vision", name: "Vision (Qwen3-VL)", api: "openai-compat", apiKeyEnv: [], baseUrl: "", models: [], noKey: true },
  { id: "coder", name: "Qwen3-Coder 30B", api: "openai-compat", apiKeyEnv: [], baseUrl: "", models: [], noKey: true },
  { id: "colab-gptoss", name: "gpt-oss-20b (Colab)", api: "openai-compat", apiKeyEnv: [], baseUrl: "https://colab-llm.saonbd.bond/v1", models: ["ggml-org/gpt-oss-20b-GGUF"] },
  { id: "kaggle-qwen3", name: "Qwen3-30B (Kaggle)", api: "openai-compat", apiKeyEnv: [], baseUrl: "https://kaggle-llm.saonbd.bond/v1", models: ["qwen3-30b-a3b"] },
];

export function getProvider(id: string): ProviderDef | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

export interface ResolvedProvider {
  def: ProviderDef;
  apiKey: string;
  model: string;
  baseUrl: string;
  /** Optional cheaper model for side work (compaction, read-only sub-agents). */
  fastModel?: string;
  /** Configured context window override (tokens). */
  contextWindow?: number;
}

/* apiKeyCmd: resolve a key by running a user-configured command (OS keychain,
 * pass, op, bw…). Output is treated as a secret — never logged or included in
 * errors. Results are cached briefly so repeated resolveApiKey calls don't
 * spawn a process each time. */
const apiKeyCmdCache = new Map<string, { key?: string; ts: number }>();
const APIKEY_CMD_TTL_MS = 60_000;
const MAX_KEY_LEN = 4096;

let warnedLooseConfig = false;
/* apiKeyCmd runs a shell command stored in config.json — if that file is
 * group/world-writable, anyone on the box could plant a command and get code
 * execution as this user. Refuse in that case (stored key/env still work). */
function apiKeyCmdAllowed(): boolean {
  if (process.platform === "win32") return true;
  try {
    if (statSync(join(brosDir(), "config.json")).mode & 0o022) {
      if (!warnedLooseConfig) {
        warnedLooseConfig = true;
        console.error("brosai: ignoring apiKeyCmd — config.json is group/world-writable; chmod 600 it to enable");
      }
      return false;
    }
  } catch { /* no config file yet — nothing to protect */ }
  return true;
}

export function execApiKeyCmd(cmd: string): string | undefined {
  if (!apiKeyCmdAllowed()) return undefined;
  const cached = apiKeyCmdCache.get(cmd);
  if (cached && Date.now() - cached.ts < APIKEY_CMD_TTL_MS) return cached.key;
  let key: string | undefined;
  try {
    const out = execFileSync(cmd, {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 64 * 1024,
      shell: true,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const v = String(out).trim().split(/\r?\n/)[0]?.trim();
    if (v && v.length <= MAX_KEY_LEN) key = v;
  } catch { /* command missing/failed — treated as no key */ }
  apiKeyCmdCache.set(cmd, { key, ts: Date.now() });
  return key;
}

export function resolveApiKey(providerId: string, stored?: ProviderSettings): { apiKey?: string; source?: string } {
  // apiKeyCmd wins over a stored plaintext key — setting it is an explicit
  // opt-in to an external secret store.
  const cmd = stored?.apiKeyCmd?.trim();
  if (cmd) {
    const k = execApiKeyCmd(cmd);
    if (k) return { apiKey: k, source: "keycmd" };
  }
  if (typeof stored?.apiKey === "string" && stored.apiKey.trim()) {
    return { apiKey: stored.apiKey.trim(), source: "config" };
  }
  const def = getProvider(providerId);
  for (const envName of def?.apiKeyEnv ?? []) {
    const v = process.env[envName]?.trim();
    if (v) return { apiKey: v, source: `env:${envName}` };
  }
  const generic = process.env.BROSAI_API_KEY?.trim();
  if (generic) return { apiKey: generic, source: "env:BROSAI_API_KEY" };
  return {};
}

export function isProviderConfigured(providerId: string, stored?: ProviderSettings): boolean {
  const def = getProvider(providerId);
  return !!def?.noKey || !!resolveApiKey(providerId, stored).apiKey;
}

export function safeProviderBaseUrl(value?: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return undefined;
    if ([...url.searchParams.keys()].some((key) => /key|token|secret|password|auth/i.test(key))) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

export function resolveProvider(opts: {
  providerId?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
}): ResolvedProvider {
  const cfg = readConfig();
  const providerId =
    opts.providerId ??
    cfg.lastUsedProvider ??
    (process.env.BROSAI_PROVIDER?.trim() || "openrouter");

  const base = getProvider(providerId);
  if (!base) throw new Error(`Unknown provider "${providerId}". Known: ${PROVIDERS.map((p) => p.id).join(", ")}`);

  const stored = cfg.providers[providerId]?.settings;
  const def = stored?.name ? { ...base, name: stored.name } : base;
  const { apiKey: resolvedKey } = opts.apiKey ? { apiKey: opts.apiKey } : resolveApiKey(providerId, stored);
  const apiKey = resolvedKey ?? (def.noKey ? "ollama" : undefined);

  if (!apiKey) {
    const envHint = def.apiKeyEnv.length ? `Set ${def.apiKeyEnv.join(" or ")}` : "Set BROSAI_API_KEY";
    throw new Error(`No API key for provider "${providerId}". ${envHint}, or run: brosai auth ${providerId}`);
  }

  // Empty strings in config count as unset — a wizard-saved "" must not
  // shadow the provider's built-in default (or crash resolveProvider).
  const pick = (v?: string) => (v?.trim() ? v : undefined);
  const model = opts.model ?? pick(stored?.model) ?? process.env.BROSAI_MODEL?.trim() ?? def.models[0];
  if (!model) {
    throw new Error(
      def.id === "ollama"
        ? `No model selected for ollama. Run: brosai models  (or brosai -p ollama -m <model>)`
        : `No model for provider "${providerId}". Pass --model <id>`,
    );
  }

  const envBase = providerId === "ollama"
    ? process.env.BROSAI_OLLAMA_URL?.trim() || process.env.OLLAMA_BASE_URL?.trim()
    : undefined;
  const baseUrl = pick(opts.baseUrl) ?? pick(stored?.baseUrl) ?? pick(envBase) ?? def.baseUrl;
  if (!baseUrl) throw new Error(`Provider "${providerId}" needs a baseUrl (--base-url or config)`);

  const fastModel = stored?.fastModel?.trim() || process.env.BROSAI_FAST_MODEL?.trim() || undefined;
  const contextWindow = stored?.contextWindow && stored.contextWindow > 0 ? stored.contextWindow : undefined;
  return { def, apiKey, model, baseUrl, fastModel, contextWindow };
}

export function storeKey(providerId: string, apiKey: string, extra: ProviderSettings = {}): void {
  const def = getProvider(providerId);
  if (!def) throw new Error(`Unknown provider "${providerId}"`);
  const existing = readConfig().providers[providerId]?.settings ?? {};
  saveProviderSettings(providerId, { ...existing, ...extra, apiKey }, { setLastUsed: true });
}
