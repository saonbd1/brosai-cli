import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { brosDir } from "./config.ts";

/**
 * Google sign-in + email whitelist for `brosai web` when exposed publicly.
 * Activated by BROS_ADMIN_EMAILS (comma-separated). Sessions are HMAC-signed
 * cookies — no passwords, no user DB. BROS_WEB_TOKEN still works as fallback.
 */

const GOOGLE_CLIENT_ID = process.env.BROS_GOOGLE_CLIENT_ID?.trim() ?? "";
const GOOGLE_CLIENT_SECRET = process.env.BROS_GOOGLE_CLIENT_SECRET?.trim() ?? "";
const ADMIN_URL = (process.env.BROS_ADMIN_URL?.trim() || "").replace(/\/$/, "");
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo";
const STATE_COOKIE = "brosai_oauth_state";
const SESSION_COOKIE = "brosai_admin";
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

function whitelist(): Set<string> {
  return new Set(
    (process.env.BROS_ADMIN_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function adminAuthEnabled(): boolean {
  return whitelist().size > 0 && Boolean(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);
}

/* ---------------- session secret ---------------- */

let cachedSecret: string | null = null;
function sessionSecret(): string {
  if (cachedSecret) return cachedSecret;
  // Prefer the web token as HMAC key — already a secret on the box. Fall back
  // to a persisted random secret so sessions survive restarts without a token.
  const tok = process.env.BROS_WEB_TOKEN?.trim();
  if (tok) return (cachedSecret = tok);
  const f = join(brosDir(), ".admin-session-secret");
  try {
    if (existsSync(f)) return (cachedSecret = readFileSync(f, "utf8").trim());
  } catch {}
  const s = randomBytes(32).toString("hex");
  try { writeFileSync(f, s, { mode: 0o600 }); chmodSync(f, 0o600); } catch {}
  return (cachedSecret = s);
}

function sign(payload: string): string {
  return createHmac("sha256", sessionSecret()).update(payload).digest("base64url");
}

export function makeAdminToken(): string {
  const exp = String(Date.now() + SESSION_TTL_MS);
  return `${exp}.${sign("admin." + exp)}`;
}

export function validAdminToken(token: string | undefined): boolean {
  if (!token) return false;
  const dot = token.indexOf(".");
  if (dot < 0) return false;
  const exp = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const n = Number(exp);
  if (!Number.isFinite(n) || n < Date.now()) return false;
  const expect = sign("admin." + exp);
  const a = Buffer.from(sig), b = Buffer.from(expect);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

/* ---------------- one-time login tokens ----------------
 * The OAuth callback can't reliably set the session cookie — it's a
 * cross-site navigation from accounts.google.com and some browsers drop
 * cookies set on such responses. Instead we issue a short-lived one-time
 * token; a same-origin page exchanges it via fetch (first-party, always works).
 */

const pendingLogins = new Map<string, number>(); // gt -> expiry ms
const LOGIN_TOKEN_TTL = 60_000;

export function issueLoginToken(): string {
  const gt = crypto.randomUUID();
  pendingLogins.set(gt, Date.now() + LOGIN_TOKEN_TTL);
  // opportunistic sweep
  if (pendingLogins.size > 500) for (const [k, exp] of pendingLogins) if (exp < Date.now()) pendingLogins.delete(k);
  return gt;
}

export function consumeLoginToken(gt: string): boolean {
  const exp = pendingLogins.get(gt);
  pendingLogins.delete(gt);
  return exp !== undefined && exp >= Date.now();
}

export function adminSessionCookieValue(): string {
  return sessionCookie(makeAdminToken());
}

/* ---------------- OAuth flow ---------------- */

function publicBase(req: IncomingMessage): string {
  if (ADMIN_URL) return ADMIN_URL;
  const host = req.headers.host ?? "localhost";
  const proto = (req.headers["x-forwarded-proto"] as string) || "http";
  return `${proto}://${host}`;
}

export function redirect(res: ServerResponse, location: string, cookie?: string | string[]): void {
  const headers: Record<string, string | string[]> = { location, "cache-control": "no-store" };
  if (cookie) headers["set-cookie"] = Array.isArray(cookie) ? cookie : [cookie];
  res.writeHead(302, headers);
  res.end();
}

export function handleGoogleStart(req: IncomingMessage, res: ServerResponse): void {
  const state = crypto.randomUUID();
  const redirectUri = `${publicBase(req)}/auth/google/callback`;
  const authUrl = new URL(GOOGLE_AUTH_URL);
  authUrl.search = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    access_type: "online",
    prompt: "select_account",
  }).toString();
  redirect(res, authUrl.toString(), `${STATE_COOKIE}=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`);
}

export async function handleGoogleCallback(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const log = (...a: unknown[]) => console.error("[adminauth]", ...a);
  const fail = (msg: string) => { log("FAIL:", msg); return redirect(res, `/login?error=${encodeURIComponent(msg)}`); };
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const expectedState = (() => {
    const c = (req.headers.cookie ?? "").split(";").map((x) => x.trim()).find((x) => x.startsWith(STATE_COOKIE + "="));
    return c ? decodeURIComponent(c.slice(STATE_COOKIE.length + 1)) : undefined;
  })();
  if (!code || !state || !expectedState || state !== expectedState) return fail(`sign-in failed — try again (code=${!!code} state=${!!state} expected=${!!expectedState} match=${state === expectedState})`);
  log("callback ok, exchanging code");

  try {
    const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: `${publicBase(req)}/auth/google/callback`,
        grant_type: "authorization_code",
      }),
    });
    if (!tokenRes.ok) { log("token exchange HTTP", tokenRes.status); return fail("google sign-in failed"); }
    const tokenJson = (await tokenRes.json()) as { id_token?: string };
    if (!tokenJson.id_token) return fail("google sign-in failed");
    log("token exchange ok");

    const infoRes = await fetch(`${GOOGLE_TOKENINFO_URL}?id_token=${encodeURIComponent(tokenJson.id_token)}`);
    if (!infoRes.ok) { log("tokeninfo HTTP", infoRes.status); return fail("could not verify identity"); }
    const info = (await infoRes.json()) as { aud?: string; email?: string; email_verified?: string };
    log("identity:", info.email, "aud-match:", info.aud === GOOGLE_CLIENT_ID, "verified:", info.email_verified);
    if (info.aud !== GOOGLE_CLIENT_ID) return fail("identity mismatch");
    if (info.email_verified !== "true" && info.email_verified !== "1") return fail("email not verified");

    const email = (info.email ?? "").toLowerCase();
    if (!whitelist().has(email)) { log("not whitelisted:", email, "list:", [...whitelist()].join(",")); return fail("this account is not authorized"); }
    log("whitelisted, issuing session for", email);

    const gt = issueLoginToken();
    redirect(res, `/auth/complete?gt=${gt}`, `${STATE_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  } catch {
    return fail("sign-in failed — try again");
  }
}

/* ---------------- login page ---------------- */

export const LOGIN_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BrosAI — Sign in</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#080d1c;color:#eef2ff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
.card{background:#0e1524;border:1px solid #1f2d49;border-radius:16px;padding:36px 32px;width:100%;max-width:360px;text-align:center}
h1{font-size:20px;margin:0 0 6px}.sub{color:#9aa8c2;font-size:13px;margin-bottom:22px;line-height:1.5}
a.g{display:flex;align-items:center;justify-content:center;gap:10px;background:#fff;color:#1f1f1f;border-radius:10px;padding:12px;font-size:14.5px;font-weight:600;text-decoration:none}
a.g:hover{background:#f0f0f0}
hr{border:none;border-top:1px solid #1f2d49;margin:20px 0}
input{width:100%;box-sizing:border-box;background:#080d1c;border:1px solid #1f2d49;border-radius:9px;color:#eef2ff;padding:10px 12px;font-size:14px;margin-bottom:10px;outline:none}
button{width:100%;background:#5b5cf0;color:#fff;border:none;border-radius:10px;padding:11px;font-size:14.5px;font-weight:600;cursor:pointer}
.err{color:#fb7185;font-size:12.5px;margin-top:10px;min-height:16px}
</style></head><body>
<div class="card">
<h1>bros<i style="color:#22d3ee">ai</i></h1>
<p class="sub">Private instance — authorized accounts only.</p>
<a class="g" href="/auth/google">
<svg width="17" height="17" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 3.18-2.26 5.88-4.78 7.68l7.73 6c4.51-4.18 7.09-10.36 7.09-17.15z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>
Continue with Google</a>
<hr>
<form onsubmit="event.preventDefault();location.href='/?token='+encodeURIComponent(document.getElementById('t').value)">
<input id="t" type="password" placeholder="access token" autocomplete="off">
<button type="submit">Use token</button>
</form>
<div class="err" id="e"></div>
</div>
<script>const e=new URLSearchParams(location.search).get('error');if(e)document.getElementById('e').textContent=e;</script>
</body></html>`;
