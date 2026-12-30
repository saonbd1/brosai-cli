import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brosDir } from "./config.ts";

/**
 * Context-window auto-detection.
 *
 * Resolution order (see syncContextWindow in cli.ts):
 *   manual pin/env → provider setting → THIS cache → model-name heuristic.
 *
 * Detection probes the server's own metadata endpoints — the configured
 * window is what actually matters (e.g. llama.cpp -c 8192 ≠ model max).
 * Results cache to ~/.brosai/modelctx.json for CACHE_TTL_MS.
 */

const CACHE_TTL_MS = 7 * 86_400_000;
const PROBE_TIMEOUT_MS = 4_000;

interface CacheEntry { window: number; source: string; ts: number }
type Cache = Record<string, CacheEntry>;

function cachePath(): string {
  return join(brosDir(), "modelctx.json");
}

function cacheKey(baseUrl: string, model: string): string {
  return `${baseUrl.replace(/\/+$/, "")}|${model}`;
}

function readCache(): Cache {
  try {
    const d = JSON.parse(readFileSync(cachePath(), "utf8"));
    return d && typeof d === "object" ? d : {};
  } catch {
    return {};
  }
}

function writeCacheEntry(key: string, entry: CacheEntry): void {
  try {
    const p = cachePath();
    if (!existsSync(p)) mkdirSync(join(brosDir()), { recursive: true, mode: 0o700 });
    const c = readCache();
    c[key] = entry;
    writeFileSync(p, JSON.stringify(c, null, 1), { mode: 0o600 });
  } catch {}
}

/** Synchronous cache read — safe to call inside syncContextWindow. */
export function cachedContextWindow(baseUrl: string | undefined, model: string): number | undefined {
  if (!baseUrl) return undefined;
  const e = readCache()[cacheKey(baseUrl, model)];
  if (!e || Date.now() - e.ts > CACHE_TTL_MS || !Number.isFinite(e.window) || e.window <= 0) return undefined;
  return Math.floor(e.window);
}

/** Depth-limited search for a context-size number under common key names. */
function findContextNumber(obj: unknown, depth = 0): number | undefined {
  if (depth > 6 || obj == null || typeof obj !== "object") return undefined;
  if (Array.isArray(obj)) {
    for (const v of obj) { const r = findContextNumber(v, depth + 1); if (r) return r; }
    return undefined;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (/context_length|n_ctx|max_model_len|context_window|ctx_size/i.test(k) && typeof v === "number" && v >= 1024 && v <= 10_000_000) return v;
    if (v && typeof v === "object") { const r = findContextNumber(v, depth + 1); if (r) return r; }
  }
  return undefined;
}

async function getJson(url: string, headers: Record<string, string>, timeoutMs = PROBE_TIMEOUT_MS): Promise<any | undefined> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  }
}

async function postJson(url: string, body: unknown, headers: Record<string, string>): Promise<any | undefined> {
  try {
    const res = await fetch(url, {
      method: "POST",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  }
}

/** Probe server metadata endpoints for the model's context window. Returns undefined when nothing reports one. */
export async function detectContextWindow(baseUrl: string, model: string, apiKey?: string): Promise<{ window: number; source: string } | undefined> {
  const base = baseUrl.replace(/\/+$/, "");
  const root = base.replace(/\/v1$/, "");
  const headers: Record<string, string> = {};
  if (apiKey?.trim()) headers.authorization = `Bearer ${apiKey.trim()}`;

  // 1) OpenAI-compatible /models — OpenRouter, some vLLM/LM Studio builds expose context_length.
  const models = await getJson(`${base}/models`, headers);
  const entry = Array.isArray(models?.data) ? models.data.find((m: any) => String(m?.id ?? "") === model) : undefined;
  const fromList = findContextNumber(entry);
  if (fromList) return { window: fromList, source: "models-api" };

  // 2) llama.cpp server props — reflects the actual -c/--ctx-size the server runs with.
  const props = await getJson(`${root}/props`, headers);
  const fromProps = findContextNumber(props);
  if (fromProps) return { window: fromProps, source: "server-props" };

  // 3) Ollama /api/show — model_info.*.context_length (and friends).
  const show = await postJson(`${root}/api/show`, { model }, headers);
  const fromShow = findContextNumber(show?.model_info) ?? findContextNumber(show);
  if (fromShow) return { window: fromShow, source: "ollama-show" };

  // 4) LM Studio native API — loaded_instances config.
  const lms = await getJson(`${root}/api/v0/models`, headers);
  const lmsModel = Array.isArray(lms?.data) ? lms.data.find((m: any) => String(m?.id ?? m?.key ?? "") === model || String(m?.id ?? "").endsWith("/" + model)) : undefined;
  const fromLms = findContextNumber(lmsModel?.loaded_instances) ?? findContextNumber(lmsModel);
  if (fromLms) return { window: fromLms, source: "lmstudio" };

  return undefined;
}

/**
 * Model-name heuristic: the *documented* context window for a model family,
 * used when neither a manual pin nor a server probe has answered. Keyed on the
 * model id itself (provider-agnostic, since many providers re-host the same
 * models), with a provider fallback for bare ids. Deliberately generous —
 * compaction still triggers at 80%, so overshooting is safe; undershooting
 * (the old 32k default) compacted sessions needlessly.
 */
export function guessContextWindow(providerId: string, model: string): number {
  const m = model.toLowerCase();
  if (/claude/.test(m) || providerId === "anthropic") return 200_000;
  if (/gpt-5/.test(m)) return 400_000;
  if (/gpt-4\.1/.test(m)) return 1_000_000;
  if (/gpt-4o/.test(m)) return 128_000;
  if (/\bo[134](?:-|$)/.test(m)) return 200_000;
  if (/gemini/.test(m)) return 1_000_000;
  if (/deepseek/.test(m)) return 128_000;
  if (/qwen3/.test(m)) return 262_144;
  if (/qwen/.test(m)) return 131_072;
  if (/gpt-oss/.test(m)) return 131_072;
  if (/llama-?3\.3/.test(m)) return 131_072;
  if (/llama-?4/.test(m)) return 1_000_000;
  if (/llama/.test(m)) return 128_000;
  if (/gemma/.test(m)) return 131_072;
  if (/mistral|mixtral/.test(m)) return 32_768;
  if (/nemotron/.test(m)) return 262_144;
  if (/kimi/.test(m)) return 262_144;
  return 128_000;
}

const inFlight = new Set<string>();

/** Fire-and-forget detection; populates the cache for subsequent syncContextWindow calls. */
export function warmContextWindow(baseUrl: string | undefined, model: string, apiKey?: string): void {
  if (!baseUrl || !model) return;
  const key = cacheKey(baseUrl, model);
  if (inFlight.has(key)) return;
  const e = readCache()[key];
  if (e && Date.now() - e.ts <= CACHE_TTL_MS) return;
  inFlight.add(key);
  void detectContextWindow(baseUrl, model, apiKey)
    .then((r) => { if (r) writeCacheEntry(key, { window: r.window, source: r.source, ts: Date.now() }); })
    .catch(() => {})
    .finally(() => inFlight.delete(key));
}
