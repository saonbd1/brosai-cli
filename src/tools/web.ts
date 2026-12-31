import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { canUseReaderProxy, safeFetch } from "./netguard.ts";
import { invalidateFileListCache, readBodyCapped } from "./fast.ts";
import { clip, MAX_OUTPUT, safePath } from "./helpers.ts";
import type { ToolContext, ToolDef, ToolResult } from "./types.ts";

// web_fetch cache: repeat fetches of the same URL within 5 minutes are served
// from memory. Only stripped text up to WEB_FETCH_MAX_CACHE_CHARS is kept.
const WEB_FETCH_TTL_MS = 5 * 60_000;
const WEB_FETCH_CACHE_MAX = 100;
const WEB_FETCH_MAX_CACHE_CHARS = 200_000;
const webFetchCache = new Map<string, { ts: number; text: string; truncated: boolean }>();
const webSearchCache = new Map<string, { ts: number; output: string }>();

const SEARCH_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36";

const FETCH_HEADERS: Record<string, string> = {
  "user-agent": SEARCH_UA,
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9",
  "upgrade-insecure-requests": "1",
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  "sec-fetch-user": "?1",
};
const FETCH_FALLBACK_STATUSES = new Set([403, 405, 429, 503]);

function looksLikeChallenge(s: string): boolean {
  return /just a moment|cf-chl|challenge-platform|checking your browser|verify you are human|attention required|cf-error-details/i.test(s.slice(0, 8000));
}

/** Fallback reader proxy for sites that block direct fetching. */
async function fetchViaJina(u: URL): Promise<{ text: string; truncated: boolean } | null> {
  // Privacy gate: private hosts, credentials in the URL, or token-like parameters never go to a third party.
  if (!canUseReaderProxy(u)) return null;
  try {
    const target = new URL(u.toString());
    target.hash = ""; // fragments can carry tokens and are never needed server-side
    const res = await fetch(`https://r.jina.ai/${target.toString()}`, {
      signal: AbortSignal.timeout(30_000),
      headers: { "user-agent": SEARCH_UA, accept: "text/plain, text/markdown" },
    });
    if (!res.ok) return null;
    const body = await readBodyCapped(res, 2_000_000);
    if (/target url returned error|warning: target url returned error/i.test(body.text.slice(0, 2000))) return null;
    return body.text.trim() ? body : null;
  } catch {
    return null;
  }
}

function looksLikeHtml(s: string): boolean {
  return /<\/?(html|body|div|p|a|span|br|table|h[1-6]|script|style|section|article)\b/i.test(s.slice(0, 4000));
}

function htmlToText(s: string): string {
  return s
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();
}

function stripHtml(s: string): string {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"").replace(/&apos;/g, String.fromCharCode(39))
    .replace(/\s+/g, " ")
    .trim();
}

interface SearchHit { title: string; url: string; snippet: string }

function unwrapDdg(url: string): string {
  let u = url.replace(/&amp;/g, "&");
  if (u.startsWith("//")) u = `https:${u}`;
  const uddg = u.match(/[?&]uddg=([^&]+)/);
  if (uddg) { try { u = decodeURIComponent(uddg[1]); } catch {} }
  return u;
}

function formatHits(hits: SearchHit[]): string {
  return hits.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join("\n\n");
}

/** Primary: POST to the classic HTML endpoint — clean markup, direct URLs. */
async function ddgHtmlSearch(q: string, max: number): Promise<SearchHit[] | null> {
  const res = await fetch("https://html.duckduckgo.com/html/", {
    method: "POST",
    signal: AbortSignal.timeout(20_000),
    headers: { "user-agent": SEARCH_UA, "content-type": "application/x-www-form-urlencoded", "accept-language": "en-US,en;q=0.9" },
    body: `q=${encodeURIComponent(q)}`,
  });
  if (!res.ok) return null;
  const html = await res.text();
  if (/anomaly|captcha|challenge/i.test(html.slice(0, 4000))) return null;
  const hits: SearchHit[] = [];
  const re = /<a\b[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && hits.length < max) {
    const tail = html.slice(m.index + m[0].length, m.index + m[0].length + 3000);
    const sm = tail.match(/<[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/);
    hits.push({ title: stripHtml(m[2]), url: unwrapDdg(m[1]), snippet: sm ? stripHtml(sm[1]) : "" });
  }
  return hits.length ? hits : null;
}

/** Fallback: lite endpoint (GET), table-based markup. */
async function ddgLiteSearch(q: string, max: number): Promise<SearchHit[] | null> {
  const res = await fetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`, {
    signal: AbortSignal.timeout(20_000),
    headers: { "user-agent": SEARCH_UA, "accept-language": "en-US,en;q=0.9" },
  });
  if (!res.ok) return null;
  const html = await res.text();
  if (/anomaly|captcha|challenge/i.test(html.slice(0, 4000))) return null;
  const hits: SearchHit[] = [];
  const anchorRe = /<a\b[^>]*>[\s\S]*?<\/a>/g;
  let am: RegExpExecArray | null;
  while ((am = anchorRe.exec(html)) && hits.length < max) {
    const whole = am[0];
    const openTag = whole.slice(0, whole.indexOf(">") + 1);
    if (!openTag.includes("result-link")) continue;
    const href = openTag.match(/href="([^"]+)"/)?.[1] ?? openTag.match(/href='([^']+)'/)?.[1];
    if (!href) continue;
    const title = stripHtml(whole.replace(/^<a\b[^>]*>/, "").replace(/<\/a>$/, ""));
    const tail = html.slice(am.index + whole.length, am.index + whole.length + 2500);
    const sm = tail.match(/<td[^>]*result-snippet[^>]*>([\s\S]*?)<\/td>/);
    hits.push({ title, url: unwrapDdg(href), snippet: sm ? stripHtml(sm[1]) : "" });
  }
  return hits.length ? hits : null;
}

const execFileP = promisify(execFile);

/** Local Scrapebox install — shells out to search_cli.py (real Google/Bing/Yahoo SERPs, no API key). Needs BROS_SCRAPEBOX_DIR pointing at the scrapebox-api folder. */
async function scrapeboxSearch(q: string, max: number): Promise<SearchHit[] | null> {
  const dir = process.env.BROS_SCRAPEBOX_DIR;
  if (!dir) return null;
  const cli = join(dir, "search_cli.py");
  if (!existsSync(cli)) return null;
  const bundledPy = join(dir, "Python", "python.exe");
  const py = existsSync(bundledPy) ? bundledPy : (process.platform === "win32" ? "python" : "python3");
  const engine = process.env.BROS_SCRAPEBOX_ENGINE || "bing";
  try {
    const { stdout } = await execFileP(py, [cli, "--engine", engine, "--keyword", q, "--pages", "1", "--max", String(max)], {
      cwd: dir, timeout: 90_000, maxBuffer: 8_000_000, windowsHide: true,
    });
    // Engine drivers log to stdout; the payload is the last line starting with '{'.
    const line = stdout.trim().split(/\r?\n/).filter((l) => l.startsWith("{")).pop();
    if (!line) return null;
    const j = JSON.parse(line);
    if (!j.ok) return null;
    const hits = (j.results ?? [])
      .filter((u: unknown): u is string => typeof u === "string" && /^https?:\/\//.test(u))
      .slice(0, max)
      .map((u: string) => {
        let title = u;
        try { title = new URL(u).hostname.replace(/^www\./, ""); } catch {}
        return { title, url: u, snippet: "" };
      });
    return hits.length ? hits : null;
  } catch {
    return null;
  }
}

/** Public SearXNG instances — free JSON API, no key. Instances die/rate-limit often, so try a few. */
const SEARXNG_INSTANCES = [
  "https://searx.be",
  "https://search.inetol.net",
  "https://baresearch.org",
];

async function searxngSearch(q: string, max: number): Promise<SearchHit[] | null> {
  for (const base of SEARXNG_INSTANCES) {
    try {
      const res = await fetch(`${base}/search?q=${encodeURIComponent(q)}&format=json`, {
        signal: AbortSignal.timeout(12_000),
        headers: { accept: "application/json", "user-agent": SEARCH_UA },
      });
      if (!res.ok) continue;
      const j: any = await res.json();
      const hits = (j.results ?? [])
        .slice(0, max)
        .map((r: any) => ({ title: String(r.title ?? ""), url: String(r.url ?? ""), snippet: String(r.content ?? "") }))
        .filter((r: SearchHit) => r.url);
      if (hits.length) return hits;
    } catch { /* try next instance */ }
  }
  return null;
}

/** Brave Search API — real index, needs BROS_BRAVE_API_KEY or BRAVE_API_KEY. Free tier ~2k queries/mo. */
async function braveSearch(q: string, max: number): Promise<SearchHit[] | null> {
  const key = process.env.BROS_BRAVE_API_KEY || process.env.BRAVE_API_KEY;
  if (!key) return null;
  try {
    const res = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=${Math.min(max, 20)}`, {
      signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/json", "x-subscription-token": key },
    });
    if (!res.ok) return null;
    const j: any = await res.json();
    const hits = (j.web?.results ?? [])
      .slice(0, max)
      .map((r: any) => ({ title: String(r.title ?? ""), url: String(r.url ?? ""), snippet: String(r.description ?? "") }))
      .filter((r: SearchHit) => r.url);
    return hits.length ? hits : null;
  } catch { return null; }
}

/** Last resort: Wikipedia opensearch — free, no key, factual topics only. */
async function wikiSearch(q: string, max: number): Promise<SearchHit[] | null> {
  try {
    const res = await fetch(`https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(q)}&limit=${max}&namespace=0&format=json`, {
      signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/json", "user-agent": SEARCH_UA },
    });
    if (!res.ok) return null;
    const j: any = await res.json();
    const titles = j?.[1] ?? [], descs = j?.[2] ?? [], urls = j?.[3] ?? [];
    const hits = titles.map((t: string, i: number) => ({ title: t, url: urls[i] ?? "", snippet: descs[i] ?? "" })).filter((r: SearchHit) => r.url);
    return hits.length ? hits : null;
  } catch { return null; }
}

async function webSearch(q: string, max: number): Promise<ToolResult> {
  try {
    // Chain: local Scrapebox (BROS_SCRAPEBOX_DIR) → Brave API (if keyed) → SearXNG → DuckDuckGo → Wikipedia.
    const hits = (await scrapeboxSearch(q, max))
      ?? (await braveSearch(q, max))
      ?? (await searxngSearch(q, max))
      ?? (await ddgHtmlSearch(q, max))
      ?? (await ddgLiteSearch(q, max))
      ?? (await wikiSearch(q, max));
    if (!hits) return { ok: false, output: "No results — every search backend returned nothing; try rephrasing the query" };
    return { ok: true, output: clip(formatHits(hits)) };
  } catch (e) {
    return { ok: false, output: `Search failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/* ---------------- free image generation (generate_image) ---------------- */

// Hard cap on image bytes we will download; guards against a hostile/broken
// endpoint pushing an unbounded body into the workspace (see the fix playbook).
const IMAGE_MAX_BYTES = 20 * 1024 * 1024;

interface GeneratedImage {
  buf: Buffer;
  contentType: string;
  width: number;
  height: number;
}

/** Fetch a URL body as bytes, streaming so oversized responses are cut early. */
async function fetchImageBytes(url: string, signal?: AbortSignal, timeoutMs = 240_000, headers?: Record<string, string>): Promise<{ buf: Buffer; contentType: string }> {
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);
  const res = await fetch(url, { signal: AbortSignal.any(signals), redirect: "follow", headers });
  if (!res.ok) throw new Error(`image API HTTP ${res.status}`);
  const ct = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!ct.startsWith("image/")) throw new Error(`unexpected content-type from image API: ${ct || "none"}`);
  if (!res.body) throw new Error("empty image response body");
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > IMAGE_MAX_BYTES) throw new Error(`image too large (>${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)}MB)`);
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return { buf: Buffer.concat(chunks), contentType: ct };
}

/** Pollinations' classic URL endpoint — free, no key, ~1 image / 45s per network. */
async function generateViaPollinations(prompt: string, w: number, h: number, signal?: AbortSignal): Promise<GeneratedImage> {
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${w}&height=${h}&nologo=true&model=flux`;
  const { buf, contentType } = await fetchImageBytes(url, signal);
  return { buf, contentType, width: w, height: h };
}

/**
 * Pollinations' authenticated endpoint (gen.pollinations.ai) — needs the
 * POLLINATIONS_API_KEY (sk_…) env var. Not throttled to 1/45s like the keyless
 * URL and gives larger images. Auth goes in the Authorization header (never in
 * the URL, which is the safer path the docs recommend).
 */
async function generateViaPollinationsKeyed(prompt: string, w: number, h: number, signal?: AbortSignal): Promise<GeneratedImage> {
  const key = process.env.POLLINATIONS_API_KEY?.trim();
  if (!key) throw new Error("Pollinations keyed source needs POLLINATIONS_API_KEY (sk_…) env var");
  const qp = new URLSearchParams({ model: "black-forest-labs/flux.1-schnell", width: String(w), height: String(h) });
  const url = `https://gen.pollinations.ai/image/${encodeURIComponent(prompt)}?${qp.toString()}`;
  const { buf, contentType } = await fetchImageBytes(url, signal, 120_000, { authorization: `Bearer ${key}` });
  return { buf, contentType, width: w, height: h };
}

/** Cloudflare Workers AI — requires a free account: set CLOUDFLARE_ACCOUNT_ID and
 *  CLOUDFLARE_API_TOKEN. Fast, ~free (thousands of images/day), not size-limited. */
async function generateViaCloudflare(prompt: string, w: number, h: number, signal?: AbortSignal): Promise<GeneratedImage> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!accountId || !apiToken) throw new Error("Cloudflare source needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN env vars");
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/@cf/black-forest-labs/flux-1-schnell`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
      // Note: no `seed` param — the flux-1-schnell model rejects it with a 400.
      body: JSON.stringify({ prompt, steps: 4 }),
      // Cloudflare free tier can be slow under load — cap it short so a slow
      // Cloudflare call falls back to Pollinations quickly instead of wedging
      // the agent for minutes (Cloudflare stays first in the priority order).
      signal: AbortSignal.any([AbortSignal.timeout(45_000), ...(signal ? [signal] : [])]),
    },
  );
  if (!res.ok) throw new Error(`Cloudflare AI HTTP ${res.status}`);
  const json: { result?: { image?: string }; success?: boolean; errors?: { message?: string }[] } = await res.json();
  if (!json.success || !json.result?.image) {
    throw new Error(`Cloudflare AI error: ${json.errors?.[0]?.message ?? "no image returned"}`);
  }
  // Response returns the JPEG as a base64 string; cap the decoded size defensively.
  const buf = Buffer.from(json.result.image, "base64");
  if (buf.length > IMAGE_MAX_BYTES) throw new Error(`image too large (>${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)}MB)`);
  return { buf, contentType: "image/jpeg", width: w, height: h };
}

/** The order sources are tried, given a requested source. Keyless Pollinations is
 *  always the last resort; keyed Pollinations and Cloudflare only run when their
 *  keys are present (their generateVia* guards throw otherwise and we fall through).
 *  Exported so tests can pin the priority without any network calls. */
export function imageSourceOrder(src?: string): string[] {
  const s = (src ?? "").trim().toLowerCase();
  if (s === "cloudflare") return ["cloudflare", "pollinations-keyed", "pollinations"];
  if (s === "pollinations-keyed") return ["pollinations-keyed", "cloudflare", "pollinations"];
  if (s === "pollinations")
    // Explicit keyless Pollinations — force it first (don't use the keyed one).
    return ["pollinations", "cloudflare", "pollinations-keyed"];
  // Default: keyed Pollinations, then Cloudflare, then keyless as the last resort.
  return ["pollinations-keyed", "cloudflare", "pollinations"];
}

/** Try the preferred source first, then the other enabled sources as fallbacks. */
async function generateFromSource(src: string, prompt: string, w: number, h: number, signal?: AbortSignal): Promise<{ img: GeneratedImage; source: string }> {
  const order = imageSourceOrder(src);
  let lastErr = "";
  for (const s of order) {
    try {
      const img = s === "cloudflare"
        ? await generateViaCloudflare(prompt, w, h, signal)
        : s === "pollinations-keyed"
          ? await generateViaPollinationsKeyed(prompt, w, h, signal)
          : await generateViaPollinations(prompt, w, h, signal);
      return { img, source: s };
    } catch (e) {
      lastErr = `${s}: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  throw new Error(lastErr || "no image source succeeded");
}

export const WEB_TOOLS: ToolDef[] = [
  {
    name: "web_fetch",
    group: "web",
    description: "Fetch a URL and return its text content (HTML stripped). Read-only.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        max_chars: { type: "integer", description: "Max characters to return (default 15000)" },
      },
      required: ["url"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      let u: URL;
      try { u = new URL(args.url); } catch { return { ok: false, output: `Bad URL: ${args.url}` }; }
      if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, output: "Only http/https URLs allowed" };
      const finish = (text: string, truncated: boolean): ToolResult => {
        const max = Math.min(args.max_chars ?? MAX_OUTPUT, 100_000);
        const note = truncated ? "\n…[page larger than 2 MB; only the beginning was read]" : "";
        return { ok: true, output: clip(text.length > max ? text.slice(0, max) + `\n…[truncated ${text.length - max} chars]` : text + note) };
      };
      const key = u.toString();
      const hit = webFetchCache.get(key);
      if (hit && Date.now() - hit.ts < WEB_FETCH_TTL_MS) return finish(hit.text, hit.truncated);
      try {
        let text = "";
        let truncated = false;
        let usedJina = false;
        let wasHtml = false; // only HTML pages are worth a reader-proxy retry; short JSON/text replies are simply short
        // Every hop — including redirects — is validated against private/loopback/
        // metadata addresses before connecting (see netguard.safeFetch).
        const res = await safeFetch(u, {
          headers: FETCH_HEADERS,
          timeoutMs: 20_000,
          maxBytes: 2_000_000,
          signal: ctx.signal,
          // test-only loopback escape hatch (inert unless BROS_NETGUARD_ALLOW_LOCAL=1)
          ...(Array.isArray((ctx as any)._netAllowLocal) ? { allowLocalOrigins: (ctx as any)._netAllowLocal as string[] } : {}),
        });
        if (res.ok) {
          const ct = res.contentType;
          if (!ct.includes("text") && !ct.includes("json") && !ct.includes("xml") && !ct.includes("html")) {
            return { ok: false, output: `Unsupported content-type: ${ct} (only text-like content)` };
          }
          const body = { text: res.text, truncated: res.truncated };
          if (looksLikeChallenge(body.text)) {
            const j = await fetchViaJina(u);
            if (j) {
              text = j.text;
              truncated = j.truncated;
              usedJina = true;
            } else {
              text = body.text;
              truncated = body.truncated;
            }
          } else {
            wasHtml = ct.includes("html") || looksLikeHtml(body.text);
            text = wasHtml ? htmlToText(body.text) : body.text;
            truncated = body.truncated;
          }
        } else {
          if (!FETCH_FALLBACK_STATUSES.has(res.status)) {
            return { ok: false, output: `HTTP ${res.status} for ${u}` };
          }
          const j = await fetchViaJina(u);
          if (!j) return { ok: false, output: `HTTP ${res.status} for ${u}` };
          text = j.text;
          truncated = j.truncated;
          usedJina = true;
        }
        if (looksLikeHtml(text)) text = htmlToText(text);
        // JS-only pages often strip down to almost nothing — try the reader proxy once.
        if (!usedJina && wasHtml && text.trim().length < 80) {
          const j = await fetchViaJina(u);
          if (j && j.text.trim().length > text.trim().length) {
            text = j.text;
            truncated = j.truncated;
          }
        }
        // Cache the stripped text (pre-clip) so different max_chars reuse it.
        if (text.length <= WEB_FETCH_MAX_CACHE_CHARS) {
          if (webFetchCache.size >= WEB_FETCH_CACHE_MAX) webFetchCache.delete(webFetchCache.keys().next().value!);
          webFetchCache.set(key, { ts: Date.now(), text, truncated });
        }
        return finish(text, truncated);
      } catch (e) {
        return { ok: false, output: `Fetch failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    },
  },
  {
    name: "web_search",
    group: "web",
    description: "Search the web. Returns result titles, URLs, and snippets. Read-only. Uses a local Scrapebox install when BROS_SCRAPEBOX_DIR is set (real Google/Bing SERPs), then Brave API (BROS_BRAVE_API_KEY/BRAVE_API_KEY), SearXNG, DuckDuckGo, and Wikipedia as fallbacks. Use for research, then web_fetch promising URLs for full content. For time-sensitive queries (news, schedules, latest, today) include the current date/year from the system prompt in the query.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        max_results: { type: "integer", description: "Max results (default 8, max 20)" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const q = String(args.query ?? "").trim();
      if (!q) return { ok: false, output: "web_search requires a query" };
      const max = Math.min(Math.max(1, Number(args.max_results) || 8), 20);
      const cacheKey = `${q}${max}`;
      const hit = webSearchCache.get(cacheKey);
      if (hit && Date.now() - hit.ts < WEB_FETCH_TTL_MS) return { ok: true, output: hit.output };
      const out = await webSearch(q, max);
      if (out.ok) {
        if (webSearchCache.size >= WEB_FETCH_CACHE_MAX) webSearchCache.delete(webSearchCache.keys().next().value!);
        webSearchCache.set(cacheKey, { ts: Date.now(), output: out.output });
      }
      return out;
    },
  },
  {
    name: "generate_image",
    group: "media",
    description: "Generate an image from a text prompt using a free image source. Tries keyed Pollinations (gen.pollinations.ai) first when POLLINATIONS_API_KEY is set, then Cloudflare Workers AI, then keyless Pollinations. Saves the image into the workspace and returns its path. To display it in the chat, embed it in your reply as ![description](/api/file?path=<workspace-relative-path>). Takes ~10-60s.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Image description" },
        path: { type: "string", description: "Output path relative to workspace (default: generated/<slug>.<ext>)" },
        width: { type: "integer", description: "Width in px (default 1024, max 2048)" },
        height: { type: "integer", description: "Height in px (default 1024, max 2048)" },
        source: { type: "string", enum: ["pollinations", "pollinations-keyed", "cloudflare"], description: "Preferred provider (default: keyed Pollinations if POLLINATIONS_API_KEY is set, else Pollinations). Cloudflare needs CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN; pollinations-keyed needs POLLINATIONS_API_KEY. Others are tried as fallbacks if the preferred one fails or is unavailable." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      const prompt = String(args.prompt ?? "").trim();
      if (!prompt) return { ok: false, output: "generate_image requires a prompt" };
      const w = Math.min(Math.max(256, Number(args.width) || 1024), 2048);
      const h = Math.min(Math.max(256, Number(args.height) || 1024), 2048);
      const preferred = String(args.source ?? "").trim().toLowerCase();
      const trySource = preferred === "cloudflare" || preferred === "pollinations-keyed" ? preferred : "pollinations";
      try {
        const { img, source } = await generateFromSource(trySource, prompt, w, h, ctx.signal);
        const { buf, contentType, width, height } = img;
        const ext = contentType.includes("png") ? ".png" : contentType.includes("webp") ? ".webp" : ".jpg";
        const slug = prompt.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "image";
        const rel = args.path ? String(args.path) : `generated/${slug}-${Date.now().toString(36)}${ext}`;
        const p = safePath(ctx, rel);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, buf);
        invalidateFileListCache();
        const urlPath = rel.replace(/\\/g, "/");
        const via = source === "pollinations" ? "" : ` (via ${source})`;
        return { ok: true, output: `Generated ${relative(ctx.cwd, p)} (${Math.round(buf.length / 1024)}KB, ${width}x${height}${via}) — embed in reply as: ![${slug}](/api/file?path=${encodeURIComponent(urlPath)})` };
      } catch (e) {
        const lastErr = e instanceof Error ? e.message : String(e);
        return { ok: false, output: `generate_image failed: ${lastErr}` };
      }
    },
  },
  {
    name: "design_audit",
    group: "design",
    description: "Render local HTML/CSS in headless Chromium at desktop (1440x900) and mobile (390x844) viewports to detect horizontal overflow, overlapping elements, broken images, clipped text, and JS errors. Uses the system Chrome/Chromium/Edge (set CHROME_BIN to override).",
    parameters: {
      type: "object",
      properties: {
        dir: { type: "string", description: "Directory containing the built/static site (default: workspace root)" },
        entry: { type: "string", description: "Entry HTML filename (default: 'index.html')" },
        url: { type: "string", description: "Optional existing localhost URL to audit instead of serving dir" },
        saveScreenshots: { type: "boolean", description: "Save desktop/mobile PNG screenshots into the workspace (default: false)" },
      },
      additionalProperties: false,
    },
    async execute(args: any, ctx: ToolContext): Promise<ToolResult> {
      // Dynamic import: the CDP auditor is only parsed/loaded when the model actually calls it.
      const { runDesignAudit } = await import("./design-audit.ts");
      // Relative paths resolve against the session workspace, not the CLI's process.cwd().
      const dir = args.dir ? safePath(ctx, String(args.dir)) : ctx.cwd;
      const url = args.url ? String(args.url) : undefined;
      if (url && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url)) {
        return { ok: false, output: `design_audit url must be a localhost URL (got: ${url})` };
      }
      const report = await runDesignAudit({ dir, entry: args.entry, url, saveScreenshots: Boolean(args.saveScreenshots) });
      // Screenshots are written to the workspace; surface workspace-relative paths so the model can embed them.
      if (report.screenshots) {
        const rel: Record<string, string> = {};
        for (const [k, v] of Object.entries(report.screenshots)) if (v) rel[k] = relative(ctx.cwd, v).replace(/\\/g, "/");
        report.screenshots = rel;
      }
      const out = JSON.stringify(report);
      // Cap the payload so a pathological page can't flood the context window.
      return { ok: report.ok || report.issues.length > 0, output: out.length > 12_000 ? out.slice(0, 12_000) + `… (${report.issues.length} issues total, truncated)` : out };
    },
  },
];
