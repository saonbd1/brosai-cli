/**
 * Network guard for agent-initiated outbound requests.
 *
 * Two consumers:
 *  - web_fetch's direct fetch (safeFetch) — must never reach loopback/private/
 *    metadata addresses, including via DNS names or HTTP redirects.
 *  - the r.jina.ai reader proxy (canUseReaderProxy) — anything that looks
 *    private or credential-bearing must never leave this machine.
 * Opt out of the reader proxy completely with BROSAI_NO_READER_PROXY=1.
 */
import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".corp", ".intranet", ".localdomain", ".home.arpa"];

/** Query/fragment parameter names that usually carry credentials or one-time codes. */
const SENSITIVE_PARAM =
  /(^|[-_.])(token|tokens|key|secret|password|passwd|pwd|auth|authorization|signature|sig|session|sessionid|sid|code|credential|credentials|cred|jwt|bearer|otp|nonce|apikey|accesstoken|refreshtoken|authtoken|idtoken)([-_.]|$)|^x-amz-|^x-goog-|^x-ms-|^sv$|^se$|^sp$/i;

function ipv4Parts(h: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.every((n) => n <= 255) ? p : null;
}

function privateV4([a, b, c]: number[]): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||            // this-net, private, loopback, multicast/reserved
    (a === 100 && b >= 64 && b <= 127) ||                      // CGNAT
    (a === 169 && b === 254) ||                                // link-local / cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/** Expand an IPv6 literal into its 8 hextets; null when unparseable. */
function ipv6Hextets(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, "");
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  // embedded dotted-quad tail (::ffff:1.2.3.4) -> two hextets
  const dot = s.lastIndexOf(":");
  if (dot >= 0 && s.slice(dot + 1).includes(".")) {
    const v4 = s.slice(dot + 1).split(".").map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = (v4[0] << 8) | v4[1];
    const lo = (v4[2] << 8) | v4[3];
    s = `${s.slice(0, dot + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => part === "" ? [] : part.split(":").map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if ([...head, ...tail].some(Number.isNaN)) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  if (fill < 0) return null;
  return [...head, ...Array(fill).fill(0), ...tail];
}

/**
 * True for loopback/private/link-local/metadata/reserved addresses — IPv4 or
 * IPv6, with or without brackets, including v4-mapped, NAT64 and 6to4 forms.
 * Non-IP input is treated as unsafe (fail closed).
 */
export function isPrivateAddress(ip: string): boolean {
  const addr = ip.trim().replace(/^\[|\]$/g, "");
  const family = isIP(addr);
  if (family === 4) {
    const p = ipv4Parts(addr);
    return p ? privateV4(p) : true;
  }
  if (family !== 6) return true;
  const h = ipv6Hextets(addr);
  if (!h) return true;
  const embedded = privateV4([h[6] >> 8, h[6] & 255, h[7] >> 8, h[7] & 255]);
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) — last 32 bits are the v4 address
  if (h.slice(0, 5).every((x) => x === 0) && (h[5] === 0xffff || h[5] === 0)) return embedded;
  // NAT64 well-known prefix 64:ff9b::/96 — embeds an IPv4 address
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) return embedded;
  // 6to4 2002::/16 — embeds an IPv4 address in hextets 1-2
  if (h[0] === 0x2002) return privateV4([h[1] >> 8, h[1] & 255, h[2] >> 8, h[2] & 255]);
  return (
    (h.slice(0, 7).every((x) => x === 0) && h[7] <= 1) ||  // :: and ::1
    (h[0] & 0xfe00) === 0xfc00 ||                          // fc00::/7 unique-local
    (h[0] & 0xffc0) === 0xfe80 ||                          // fe80::/10 link-local
    (h[0] & 0xff00) === 0xff00                             // ff00::/8 multicast/reserved
  );
}

/** True when the host is not a public, resolvable internet name or address. */
export function isPrivateHost(hostname: string): boolean {
  let h = hostname.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) return true; // every IPv6 literal: never forward (private ranges, mapped IPv4, ...)
  if (h.includes(":")) return true;
  h = h.replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || PRIVATE_SUFFIXES.some((s) => h.endsWith(s))) return true;
  const v4 = ipv4Parts(h);
  if (v4) return privateV4(v4);
  if (!h.includes(".")) return true; // single-label names (intranet, nas, router) are internal
  return false;
}

/**
 * Resolve a hostname and report whether it points anywhere private.
 * Fails closed: unresolvable names count as unsafe. Note that a public name
 * can still resolve to loopback/private (rebind services like nip.io), which
 * a name-only check misses.
 */
export async function resolvesToPrivate(hostname: string): Promise<boolean> {
  const h = hostname.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(h)) return isPrivateAddress(h);
  if (isPrivateHost(h)) return true;
  try {
    // node:dns lookup is callback-style — wrap it, don't call it bare.
    const addrs = await new Promise<{ address: string; family: number }[]>((resolve, reject) => {
      dnsLookup(h, { all: true, verbatim: true }, (err, list) => (err ? reject(err) : resolve(list)));
    });
    return addrs.length === 0 || addrs.some((a) => isPrivateAddress(a.address));
  } catch {
    return true;
  }
}

/** True if any query or fragment parameter name looks like a credential. */
export function hasSensitiveParams(u: URL): boolean {
  const names: string[] = [];
  for (const k of u.searchParams.keys()) names.push(k);
  if (u.hash.length > 1) {
    const frag = u.hash.slice(1);
    if (frag.includes("=")) for (const part of frag.split("&")) names.push(decodeURIComponent(part.split("=")[0] ?? "").trim());
  }
  return names.some((n) => SENSITIVE_PARAM.test(n));
}

export function canUseReaderProxy(u: URL, env: Record<string, string | undefined> = process.env): boolean {
  if (env.BROSAI_NO_READER_PROXY === "1") return false;
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  if (isPrivateHost(u.hostname)) return false;
  if (hasSensitiveParams(u)) return false;
  return true;
}

/* ---------------- guarded fetch (web_fetch) ---------------- */

export interface SafeFetchOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
  /**
   * Test-only escape hatch: exact origins ("http://127.0.0.1:1234") that may be
   * reached even though they are loopback. Ignored unless BROS_NETGUARD_ALLOW_LOCAL=1
   * is exported, so production code paths can never set it by accident.
   */
  allowLocalOrigins?: string[];
}

/** True when the loopback escape hatch is explicitly enabled for this process. */
function localOverrideEnabled(): boolean {
  return process.env.BROS_NETGUARD_ALLOW_LOCAL === "1";
}

function originAllowed(u: URL, opts: SafeFetchOptions): boolean {
  if (!localOverrideEnabled() || !opts.allowLocalOrigins?.length) return false;
  try {
    return opts.allowLocalOrigins.includes(u.origin);
  } catch {
    return false;
  }
}

export interface SafeFetchResult {
  status: number;
  ok: boolean;
  contentType: string;
  text: string;
  truncated: boolean;
  finalUrl: string;
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

function blockedReason(u: URL): string | null {
  if (u.protocol !== "http:" && u.protocol !== "https:") return `unsupported protocol ${u.protocol}`;
  if (u.username || u.password) return "credentials in URL";
  return null;
}

/**
 * DNS lookup used by the socket connect: drops private addresses before a
 * connection is made. Binding the check to the actual connect attempt is what
 * defeats DNS rebinding — the name is resolved once, and only cleared
 * addresses are dialed.
 */
function guardedLookup(allowPrivate: boolean) {
  return (hostname: string, options: any, callback: any): void => {
    const opts = typeof options === "number" ? { family: options } : options ?? {};
    const family = Number(opts.family) || 0;
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addrs) => {
      if (err) return callback(err);
      let list = (addrs ?? []).filter((a) => !isPrivateAddress(a.address));
      if (allowPrivate && (addrs ?? []).length) list = addrs as typeof list;
      if (family === 4 || family === 6) list = list.filter((a) => a.family === family);
      if (!list.length) return callback(new Error(`blocked: ${hostname} resolves only to private addresses`));
      if (opts.all) return callback(null, list);
      callback(null, list[0].address, list[0].family);
    });
  };
}

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  truncated: boolean;
}

function requestOnce(u: URL, opts: SafeFetchOptions, timeoutMs: number, maxBytes: number, allowPrivate: boolean): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const isTls = u.protocol === "https:";
    const hostname = u.hostname.replace(/^\[|\]$/g, "");
    const request = isTls ? httpsRequest : httpRequest;
    let settled = false;
    const done = (fn: () => void) => { if (!settled) { settled = true; fn(); } };

    const req = request({
      hostname,
      port: u.port ? Number(u.port) : (isTls ? 443 : 80),
      path: `${u.pathname}${u.search}`,
      method: "GET",
      headers: {
        ...(opts.headers ?? {}),
        host: u.host,
        "accept-encoding": "identity", // node:http does not decompress — never ask for gzip
      },
      lookup: guardedLookup(allowPrivate),
      timeout: timeoutMs,
      signal: opts.signal,
    }, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let truncated = false;
      const finish = () => {
        const text = Buffer.concat(chunks).subarray(0, maxBytes).toString("utf8");
        done(() => resolve({ status: res.statusCode ?? 0, headers: res.headers, text, truncated }));
      };
      res.on("data", (c: Buffer) => {
        if (settled) return;
        total += c.length;
        chunks.push(c);
        if (total >= maxBytes) {
          truncated = true;
          finish();
          res.destroy();
        }
      });
      res.on("end", finish);
      res.on("error", (e) => done(() => reject(e)));
    });
    req.on("timeout", () => req.destroy(new Error(`timed out after ${timeoutMs}ms`)));
    req.on("error", (e) => done(() => reject(e)));
    req.end();
  });
}

/**
 * GET a URL with full SSRF protection: every hop (including redirects) is
 * re-validated for protocol, credentials and private/loopback/metadata
 * addresses; DNS is resolved before connecting and private answers are
 * dropped at connect time. Returns the body as text (bounded).
 */
export async function safeFetch(rawUrl: URL | string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const maxBytes = opts.maxBytes ?? 2_000_000;
  const maxRedirects = opts.maxRedirects ?? 5;
  let current: URL;
  try {
    current = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(rawUrl);
  } catch {
    throw new Error("bad URL");
  }

  for (let hop = 0; ; hop++) {
    const bad = blockedReason(current);
    if (bad) throw new Error(`blocked: ${bad}`);
    const allowPrivate = originAllowed(current, opts);
    if (!allowPrivate) {
      if (isPrivateHost(current.hostname)) throw new Error(`blocked: ${current.hostname} is a private or internal host`);
      if (await resolvesToPrivate(current.hostname)) throw new Error(`blocked: ${current.hostname} resolves to a private address`);
    }
    if (hop > maxRedirects) throw new Error(`blocked: too many redirects (more than ${maxRedirects})`);

    const res = await requestOnce(current, opts, timeoutMs, maxBytes, allowPrivate);
    if (REDIRECT_STATUS.has(res.status)) {
      const rawLoc = Array.isArray(res.headers.location) ? res.headers.location[0] : res.headers.location;
      if (!rawLoc) throw new Error(`HTTP ${res.status} redirect without a Location header`);
      let next: URL;
      try { next = new URL(rawLoc, current); } catch { throw new Error("blocked: invalid redirect target"); }
      current = next;
      continue;
    }
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      contentType: String(res.headers["content-type"] ?? ""),
      text: res.text,
      truncated: res.truncated,
      finalUrl: current.toString(),
    };
  }
}
