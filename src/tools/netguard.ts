/**
 * Decides whether a URL may be forwarded to a third-party reader proxy (r.jina.ai).
 * Anything that looks private or credential-bearing must never leave this machine.
 * Opt out completely with BROSAI_NO_READER_PROXY=1.
 */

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
