import { createHash } from "node:crypto";
import type { ResolvedProvider } from "../secrets.ts";

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type StreamEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "usage"; input: number; output: number; cacheRead?: number; cacheWrite?: number }
  | { type: "done"; finishReason?: string }
  | { type: "warning"; message: string }
  | { type: "error"; message: string };

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  /** Data URLs (data:image/...;base64,...) attached to this message. */
  images?: string[];
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatParams {
  messages: ChatMessage[];
  tools: ToolSpec[];
  signal?: AbortSignal;
  maxTokens?: number;
  /** Reasoning effort hint: "high" | "medium" | "low" | "none". Ignored by providers without support. */
  reasoning?: string;
}

export interface AssistantTurn {
  content: string;
  toolCalls: ToolCall[];
  usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  finishReason?: string;
}

const sleep = (ms: number, signal?: AbortSignal | null) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(signal!.reason ?? new Error("aborted")); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

// Cerebras-style TPM quotas refill continuously, so a per-minute window needs
// up to ~60s to recover — far longer than the 5xx backoff below.
const RATE_LIMIT_BUDGET_MS = 120_000;
// A provider that accepts the connection but never sends headers would hang
// fetch() forever — cap each attempt. Streams get a separate stall timeout.
const HEADERS_TIMEOUT_MS = 120_000;
const STREAM_STALL_MS = 180_000;

function retryAfterMs(res: Response): number | null {
  const raw = res.headers.get("retry-after");
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return null;
}

async function fetchWithRetry(url: string, init: RequestInit, retries = 3): Promise<Response> {
  const rateLimitDeadline = Date.now() + RATE_LIMIT_BUDGET_MS;
  let transient = 0;
  let rateLimited = 0;
  for (;;) {
    let res: Response;
    // Per-attempt timeout chained to the caller's signal: retries and
    // rate-limit sleeps are unaffected, but a blackholed endpoint fails.
    const ac = new AbortController();
    const onUserAbort = () => ac.abort(init.signal?.reason);
    if (init.signal?.aborted) ac.abort(init.signal.reason);
    else init.signal?.addEventListener("abort", onUserAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, HEADERS_TIMEOUT_MS);
    try {
      res = await fetch(url, { ...init, signal: ac.signal });
    } catch (e) {
      if (init.signal?.aborted) throw e;
      if (transient < retries) {
        await sleep(1000 * 2 ** transient, init.signal);
        transient++;
        continue;
      }
      throw timedOut ? new Error(`provider did not respond within ${HEADERS_TIMEOUT_MS / 1000}s`) : e;
    } finally {
      clearTimeout(timer);
      init.signal?.removeEventListener("abort", onUserAbort);
    }
    if (res.ok) return res;
    if (res.status === 429 && Date.now() < rateLimitDeadline) {
      const wait = retryAfterMs(res) ?? Math.min(30_000, 2000 * 2 ** rateLimited);
      rateLimited++;
      await sleep(Math.min(wait, Math.max(0, rateLimitDeadline - Date.now())), init.signal);
      continue;
    }
    if (res.status >= 500 && transient < retries) {
      await sleep(1000 * 2 ** transient, init.signal);
      transient++;
      continue;
    }
    const body = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${body.slice(0, 500)}`);
  }
}

/**
 * reader.read() that rejects if no chunk arrives within STREAM_STALL_MS
 * (or the caller aborts). Prevents a silently-dead stream from hanging a turn.
 */
function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    const cleanup = () => { clearTimeout(t); signal?.removeEventListener("abort", onAbort); };
    const t = setTimeout(() => {
      cleanup();
      void reader.cancel().catch(() => {});
      reject(new Error(`provider stream stalled — no data for ${STREAM_STALL_MS / 1000}s`));
    }, STREAM_STALL_MS);
    const onAbort = () => {
      cleanup();
      void reader.cancel().catch(() => {});
      reject(signal!.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (v) => { cleanup(); resolve(v); },
      (e) => { cleanup(); reject(e); },
    );
  });
}

/* ---------------- OpenAI-compatible ---------------- */

async function* openaiCompatStream(provider: ResolvedProvider, params: ChatParams): AsyncGenerator<StreamEvent> {
  const url = `${provider.baseUrl.replace(/\/$/, "")}/chat/completions`;
  const tools = params.tools.length
    ? params.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }))
    : undefined;

  const res = await fetchWithRetry(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${provider.apiKey}` },
    body: JSON.stringify({
      model: provider.model,
      messages: params.messages.map((m) => {
        if (!m.images?.length) return m;
        const parts: unknown[] = [];
        if (m.content) parts.push({ type: "text", text: m.content });
        for (const url of m.images) parts.push({ type: "image_url", image_url: { url } });
        const { images: _img, ...rest } = m;
        return { ...rest, content: parts };
      }),
      tools,
      tool_choice: tools ? "auto" : undefined,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: params.maxTokens,
      ...(params.reasoning ? reasoningBodies(params.reasoning).openai : {}),
      // OpenAI routes prefix-cache lookups by key; a stable per-conversation key
      // keeps hits high. Harmless no-op semantics elsewhere, so only OpenAI gets it.
      ...(provider.def.id === "openai"
        ? { prompt_cache_key: "brosai-" + createHash("sha256").update(params.messages[0]?.content ?? "").digest("hex").slice(0, 16) }
        : {}),
    }),
    signal: params.signal,
  });

  if (!res.body) throw new Error("Empty response body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();
  // Set when the provider signals a clean end ([DONE] or finish_reason). If the
  // socket just closes without either, the reply was truncated mid-flight.
  let sawEnd = false;

  try {
    for (;;) {
      const { done, value } = await readChunk(reader, params.signal);
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") {
          sawEnd = true;
          for (const [i, tc] of [...toolAcc.entries()].sort((a, b) => a[0] - b[0])) {
            yield { type: "tool_call", id: tc.id || `call_${i}`, name: tc.name, arguments: tc.args };
          }
          toolAcc.clear();
          return;
        }
        let payload: any;
        try { payload = JSON.parse(data); } catch { continue; }
        const choice = payload.choices?.[0];
        const delta = choice?.delta;
        if (delta?.content) yield { type: "text", delta: delta.content };
        if (Array.isArray(delta?.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const i2 = tc.index ?? 0;
            const cur = toolAcc.get(i2) ?? { id: "", name: "", args: "" };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name += tc.function.name;
            if (tc.function?.arguments) cur.args += tc.function.arguments;
            toolAcc.set(i2, cur);
          }
        }
        if (payload.usage) yield {
          type: "usage",
          input: payload.usage.prompt_tokens ?? 0,
          output: payload.usage.completion_tokens ?? 0,
          // OpenAI/OpenRouter/DeepSeek report prefix-cache hits here; Anthropic-style
          // cache reads price at ~0.1x in estimateCost, so surface them when present.
          cacheRead: payload.usage.prompt_tokens_details?.cached_tokens ?? undefined,
        };
        if (choice?.finish_reason) { sawEnd = true; yield { type: "done", finishReason: choice.finish_reason }; }
      }
    }
    for (const [i, tc] of [...toolAcc.entries()].sort((a, b) => a[0] - b[0])) {
      yield { type: "tool_call", id: tc.id || `call_${i}`, name: tc.name, arguments: tc.args };
    }
    if (!sawEnd && !params.signal?.aborted) {
      yield { type: "warning", message: "provider closed the stream before finishing — the reply or tool call may be truncated" };
    }
  } finally {
    reader.releaseLock();
  }
}

/* ---------------- Anthropic ---------------- */

async function* anthropicStream(provider: ResolvedProvider, params: ChatParams): AsyncGenerator<StreamEvent> {
  const url = `${provider.baseUrl.replace(/\/$/, "")}/v1/messages`;
  const system = params.messages.filter((m) => m.role === "system").map((m) => m.content ?? "").join("\n\n");
  const messages = params.messages.filter((m) => m.role !== "system").map((m) => {
    if (m.role === "tool") {
      return { role: "user", content: [{ type: "tool_result", tool_use_id: m.tool_call_id, content: m.content ?? "" }] };
    }
    if (m.role === "assistant" && m.tool_calls?.length) {
      const blocks: any[] = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const tc of m.tool_calls) {
        let input: unknown = {};
        try { input = JSON.parse(tc.function.arguments || "{}"); } catch {}
        blocks.push({ type: "tool_use", id: tc.id, name: tc.function.name, input });
      }
      return { role: "assistant", content: blocks };
    }
    if (m.role === "user" && m.images?.length) {
      const blocks: any[] = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const url of m.images) {
        const mm = url.match(/^data:([^;,]+);base64,(.*)$/s);
        if (mm) blocks.push({ type: "image", source: { type: "base64", media_type: mm[1], data: mm[2] } });
      }
      return { role: "user", content: blocks };
    }
    return { role: m.role, content: m.content ?? "" };
  });

  // Prompt caching: mark the last message's tail block so each turn reuses the
  // previous turn's cached prefix (system+tools+history). Anthropic allows up to
  // 4 breakpoints; below the model's minimum cacheable size the markers are ignored.
  const CACHE = { type: "ephemeral" } as const;
  const lastMsg = messages[messages.length - 1];
  if (lastMsg) {
    const c = lastMsg.content;
    if (typeof c === "string") {
      if (c) lastMsg.content = [{ type: "text", text: c, cache_control: CACHE }];
    } else if (Array.isArray(c) && c.length) {
      const blocks = c.slice();
      const tail = blocks[blocks.length - 1];
      if (tail && typeof tail === "object" && !("cache_control" in tail))
        blocks[blocks.length - 1] = { ...tail, cache_control: CACHE };
      lastMsg.content = blocks;
    }
  }

  const tools = params.tools.length
    ? params.tools.map((t, i) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
        ...(i === params.tools.length - 1 ? { cache_control: CACHE } : {}),
      }))
    : undefined;

  const res = await fetchWithRetry(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": provider.apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "tools-2024-04-04,prompt-caching-2024-07-31",
    },
    body: JSON.stringify({
      model: provider.model,
      max_tokens: params.maxTokens ?? 8192,
      ...(params.reasoning ? reasoningBodies(params.reasoning).anthropic : {}),
      system: system ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] : undefined,
      messages,
      tools,
    }),
    signal: params.signal,
  });

  if (!res.body) throw new Error("Empty response body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const toolAcc = new Map<number, { id: string; name: string; json: string }>();

  try {
    for (;;) {
      const { done, value } = await readChunk(reader, params.signal);
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let ev: any;
        try { ev = JSON.parse(data); } catch { continue; }
        switch (ev.type) {
          case "content_block_delta": {
            const d = ev.delta;
            if (d?.type === "text_delta" && d.text) yield { type: "text", delta: d.text };
            if (d?.type === "input_json_delta" && d.partial_json != null) {
              const cur = toolAcc.get(ev.index) ?? { id: "", name: "", json: "" };
              cur.json += d.partial_json;
              toolAcc.set(ev.index, cur);
            }
            break;
          }
          case "content_block_start": {
            const cb = ev.content_block;
            if (cb?.type === "tool_use") toolAcc.set(ev.index, { id: cb.id ?? "", name: cb.name ?? "", json: "" });
            break;
          }
          case "message_delta":
            if (ev.delta?.stop_reason) yield { type: "done", finishReason: ev.delta.stop_reason };
            if (ev.usage) yield { type: "usage", input: ev.usage.input_tokens ?? 0, output: ev.usage.output_tokens ?? 0 };
            break;
          case "message_start": {
            const u = ev.message?.usage;
            if (u) yield { type: "usage", input: u.input_tokens ?? 0, output: 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
            break;
          }
          case "error":
            yield { type: "error", message: ev.error?.message ?? "provider error" };
            break;
        }
      }
    }
    for (const [i, tc] of [...toolAcc.entries()].sort((a, b) => a[0] - b[0])) {
      yield { type: "tool_call", id: tc.id || `toolu_${i}`, name: tc.name, arguments: tc.json };
    }
  } finally {
    reader.releaseLock();
  }
}

/* ---------------- Public API ---------------- */

/** Reasoning-effort mapping per API family: [OpenAI-style, Anthropic-style budget_tokens]. */
function reasoningBodies(effort: string | undefined): { openai: Record<string, unknown>; anthropic: Record<string, unknown> } {
  const none = { openai: {}, anthropic: {} };
  switch (effort) {
    case "high": return { openai: { reasoning_effort: "high" }, anthropic: { thinking: { type: "enabled", budget_tokens: 16384 } } };
    case "low": return { openai: { reasoning_effort: "low" }, anthropic: { thinking: { type: "enabled", budget_tokens: 2048 } } };
    case "medium": return { openai: { reasoning_effort: "medium" }, anthropic: { thinking: { type: "enabled", budget_tokens: 6144 } } };
    default: return none;
  }
}

export function chatStream(provider: ResolvedProvider, params: ChatParams): AsyncGenerator<StreamEvent> {
  return provider.def.api === "anthropic" ? anthropicStream(provider, params) : openaiCompatStream(provider, params);
}

export async function chatOnce(provider: ResolvedProvider, params: ChatParams): Promise<AssistantTurn> {
  let content = "";
  const toolCalls: ToolCall[] = [];
  let usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number } | undefined;
  let finishReason: string | undefined;
  for await (const ev of chatStream(provider, params)) {
    if (ev.type === "text") content += ev.delta;
    else if (ev.type === "tool_call") toolCalls.push({ id: ev.id, type: "function", function: { name: ev.name, arguments: ev.arguments } });
    else if (ev.type === "usage") {
      usage ??= { input: 0, output: 0 };
      usage.input += ev.input; usage.output += ev.output;
      usage.cacheRead = (usage.cacheRead ?? 0) + (ev.cacheRead ?? 0);
      usage.cacheWrite = (usage.cacheWrite ?? 0) + (ev.cacheWrite ?? 0);
    }
    else if (ev.type === "done") finishReason = ev.finishReason;
    else if (ev.type === "error") throw new Error(ev.message);
  }
  return { content, toolCalls, usage, finishReason };
}
