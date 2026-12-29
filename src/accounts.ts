/**
 * Public-instance account store: username + scrypt password hash + quota
 * counters + optional encrypted BYOK key. NO chat content is ever stored —
 * conversation history lives in memory only (see publicweb.ts).
 * Backed by $BROS_DIR/accounts.json with atomic 0600 writes.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, scryptSync, timingSafeEqual, createHmac, randomUUID, createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { brosDir } from "./config.ts";

export interface UserAccount {
  id: string;
  username: string;   // display name: email for Google users, chosen name for password users
  passHash: string; // scrypt$<saltB64>$<hashB64> — "" for OAuth-only users
  auth: "password" | "google";
  googleSub?: string; // Google `sub` claim — stable unique id
  email?: string;
  createdAt: string;
  /** Quota window state — counters only, never content. */
  dayStart: string;   // YYYY-MM-DD (UTC)
  msgsToday: number;
  hourStart: number;  // epoch ms of current hour bucket
  msgsHour: number;
  /** BYOK: user's own provider credentials, AES-256-GCM encrypted at rest. */
  byok?: { provider: string; apiKeyEnc: string; model?: string; baseUrl?: string };
}

interface Store {
  users: Record<string, UserAccount>; // keyed by username (lowercase)
}

const STORE_PATH = () => join(brosDir(), "accounts.json");

function load(): Store {
  const p = STORE_PATH();
  if (!existsSync(p)) return { users: {} };
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    if (raw && typeof raw === "object" && raw.users) return raw as Store;
  } catch {}
  return { users: {} };
}

function save(s: Store): void {
  const dir = brosDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch {}
  const p = STORE_PATH();
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, p);
}

const USERNAME_RE = /^[a-z0-9_]{3,20}$/i;
const MIN_PASSWORD = 8;

function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const m = /^scrypt\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/.exec(stored);
  if (!m) return false;
  const hash = scryptSync(password, Buffer.from(m[1], "base64"), 64);
  const expected = Buffer.from(m[2], "base64");
  return hash.length === expected.length && timingSafeEqual(hash, expected);
}

export function validateUsername(u: unknown): string | null {
  if (typeof u !== "string") return null;
  const name = u.trim().toLowerCase();
  return USERNAME_RE.test(name) ? name : null;
}

export function validatePassword(p: unknown): boolean {
  return typeof p === "string" && p.length >= MIN_PASSWORD && p.length <= 200;
}

export function createUser(username: string, password: string): { ok: true; user: UserAccount } | { ok: false; error: string } {
  const name = validateUsername(username);
  if (!name) return { ok: false, error: "username must be 3-20 chars: letters, digits, underscore" };
  if (!validatePassword(password)) return { ok: false, error: `password must be ${MIN_PASSWORD}+ characters` };
  const s = load();
  if (s.users[name]) return { ok: false, error: "username already taken" };
  const now = new Date();
  const user: UserAccount = {
    id: randomUUID(),
    username: name,
    passHash: hashPassword(password),
    auth: "password",
    createdAt: now.toISOString(),
    dayStart: now.toISOString().slice(0, 10),
    msgsToday: 0,
    hourStart: now.getTime(),
    msgsHour: 0,
  };
  s.users[name] = user;
  save(s);
  return { ok: true, user };
}

export function verifyUser(username: string, password: string): UserAccount | null {
  const name = validateUsername(username);
  if (!name) return null;
  const user = load().users[name];
  if (!user || !verifyPassword(password, user.passHash)) return null;
  return user;
}

/** Get-or-create a user from a verified Google identity. Keyed by `sub` (stable). */
export function getOrCreateGoogleUser(sub: string, email: string): UserAccount {
  const s = load();
  const key = `g_${sub}`;
  const existing = s.users[key];
  if (existing) {
    if (email && existing.email !== email) { existing.email = email; save(s); }
    return existing;
  }
  const now = new Date();
  const user: UserAccount = {
    id: randomUUID(),
    username: email || `user_${sub.slice(0, 8)}`,
    passHash: "",
    auth: "google",
    googleSub: sub,
    email,
    createdAt: now.toISOString(),
    dayStart: now.toISOString().slice(0, 10),
    msgsToday: 0,
    hourStart: now.getTime(),
    msgsHour: 0,
  };
  s.users[key] = user;
  save(s);
  return user;
}

export function deleteUserById(user: UserAccount): boolean {
  const s = load();
  const key = user.auth === "google" && user.googleSub ? `g_${user.googleSub}` : user.username;
  if (!s.users[key]) return false;
  delete s.users[key];
  save(s);
  return true;
}

export function getUser(username: string): UserAccount | null {
  const name = validateUsername(username);
  return name ? load().users[name] ?? null : null;
}

export function getUserById(id: string): UserAccount | null {
  for (const u of Object.values(load().users)) if (u.id === id) return u;
  return null;
}

export function deleteUser(username: string, password: string): boolean {
  const name = validateUsername(username);
  if (!name) return false;
  const s = load();
  const user = s.users[name];
  if (!user || !verifyPassword(password, user.passHash)) return false;
  delete s.users[name];
  save(s);
  return true;
}

export interface Quota {
  allowed: boolean;
  remainingToday: number;
  remainingHour: number;
}

/** Env-tunable limits: BROS_PUBLIC_DAILY (default 50), BROS_PUBLIC_HOURLY (default 15). */
export function quotaLimits(): { daily: number; hourly: number } {
  const d = Number(process.env.BROS_PUBLIC_DAILY);
  const h = Number(process.env.BROS_PUBLIC_HOURLY);
  return { daily: Number.isFinite(d) && d > 0 ? Math.floor(d) : 50, hourly: Number.isFinite(h) && h > 0 ? Math.floor(h) : 15 };
}

export function checkQuota(user: UserAccount, limits?: { daily: number; hourly: number }): Quota {
  const { daily, hourly } = limits ?? quotaLimits();
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const hour = now.getTime();
  // normalize stale windows in-memory view (persisted lazily on recordMessage)
  const msgsToday = user.dayStart === today ? user.msgsToday : 0;
  const msgsHour = Math.floor(hour / 3_600_000) === Math.floor(user.hourStart / 3_600_000) ? user.msgsHour : 0;
  return {
    allowed: msgsToday < daily && msgsHour < hourly,
    remainingToday: Math.max(0, daily - msgsToday),
    remainingHour: Math.max(0, hourly - msgsHour),
  };
}

export function recordMessage(user: UserAccount): void {
  const s = load();
  const key = findStoreKey(s, user);
  const u = key ? s.users[key] : undefined;
  if (!u) return;
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  if (u.dayStart !== today) { u.dayStart = today; u.msgsToday = 0; }
  if (Math.floor(now.getTime() / 3_600_000) !== Math.floor(u.hourStart / 3_600_000)) { u.hourStart = now.getTime(); u.msgsHour = 0; }
  u.msgsToday++;
  u.msgsHour++;
  save(s);
}

/**
 * Atomically check-and-increment quota in one synchronous store write.
 * Concurrent chat requests can't interleave inside this function, so
 * parallel calls can't all pass the same pre-check and overshoot the cap.
 * Returns the post-increment Quota, or null when the user isn't stored.
 */
export function consumeQuota(user: UserAccount, limits?: { daily: number; hourly: number }): Quota | null {
  const { daily, hourly } = limits ?? quotaLimits();
  const s = load();
  const key = findStoreKey(s, user);
  const u = key ? s.users[key] : undefined;
  if (!u) return null;
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  if (u.dayStart !== today) { u.dayStart = today; u.msgsToday = 0; }
  if (Math.floor(now.getTime() / 3_600_000) !== Math.floor(u.hourStart / 3_600_000)) { u.hourStart = now.getTime(); u.msgsHour = 0; }
  if (u.msgsToday >= daily || u.msgsHour >= hourly) {
    return { allowed: false, remainingToday: Math.max(0, daily - u.msgsToday), remainingHour: Math.max(0, hourly - u.msgsHour) };
  }
  u.msgsToday++;
  u.msgsHour++;
  save(s);
  return { allowed: true, remainingToday: Math.max(0, daily - u.msgsToday), remainingHour: Math.max(0, hourly - u.msgsHour) };
}

/** Roll back one consumed message (e.g. the model call failed after reservation). */
export function refundMessage(user: UserAccount): void {
  const s = load();
  const key = findStoreKey(s, user);
  const u = key ? s.users[key] : undefined;
  if (!u) return;
  if (u.msgsToday > 0) u.msgsToday--;
  if (u.msgsHour > 0) u.msgsHour--;
  save(s);
}

/* ---------------- session tokens ---------------- */

let cachedSecret: string | null = null;

function sessionSecret(): string {
  if (cachedSecret) return cachedSecret;
  const env = process.env.BROS_PUBLIC_SECRET?.trim();
  if (env) return (cachedSecret = env);
  const p = join(brosDir(), "public-secret");
  if (existsSync(p)) {
    try { return (cachedSecret = readFileSync(p, "utf8").trim()); } catch {}
  }
  const dir = brosDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const secret = randomBytes(32).toString("hex");
  writeFileSync(p, secret + "\n", { mode: 0o600 });
  try { chmodSync(p, 0o600); } catch {}
  return (cachedSecret = secret);
}

const SESSION_TTL_MS = 30 * 24 * 3600 * 1000; // 30 days

export function makeSessionToken(user: UserAccount): string {
  const exp = Date.now() + SESSION_TTL_MS;
  // v2 prefix: tokens issued before cookie-domain scoping are rejected so
  // stale host-only cookies can't cause cross-subdomain redirect loops.
  const sig = createHmac("sha256", sessionSecret()).update(`v2.${user.id}.${exp}`).digest("hex");
  return `v2.${user.id}.${exp}.${sig}`;
}

const HANDOFF_TTL_MS = 60 * 1000; // one minute — just long enough for the redirect

/** Short-lived token for cross-host session handoff (chat → app subdomain).
 *  Lets the tenant host set its own cookie instead of relying on a
 *  Domain-scoped cookie surviving a cross-origin redirect chain — some
 *  mobile browsers (Safari bounce-tracking mitigation) drop those. */
export function makeHandoffToken(user: UserAccount): string {
  const exp = Date.now() + HANDOFF_TTL_MS;
  const sig = createHmac("sha256", sessionSecret()).update(`handoff.${user.id}.${exp}`).digest("hex");
  return `h.${user.id}.${exp}.${sig}`;
}

export function userFromHandoffToken(token: string | undefined): UserAccount | null {
  if (!token?.startsWith("h.")) return null;
  const m = /^h\.(.*?)\.(\d+)\.([0-9a-f]{64})$/.exec(token);
  if (!m) return null;
  const [, id, expStr, sig] = m;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return null;
  const expect = createHmac("sha256", sessionSecret()).update(`handoff.${id}.${expStr}`).digest("hex");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expect, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  for (const u of Object.values(load().users)) if (u.id === id) return u;
  return null;
}

/* ---------------- BYOK (encrypted at rest) ---------------- */

function byokKey(): Buffer {
  return createHash("sha256").update("brosai-byok:" + sessionSecret()).digest();
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", byokKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v1.${iv.toString("base64")}.${cipher.getAuthTag().toString("base64")}.${ct.toString("base64")}`;
}

export function decryptSecret(enc: string): string | null {
  const m = /^v1\.([A-Za-z0-9+/=]+)\.([A-Za-z0-9+/=]+)\.([A-Za-z0-9+/=]+)$/.exec(enc);
  if (!m) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", byokKey(), Buffer.from(m[1], "base64"));
    decipher.setAuthTag(Buffer.from(m[2], "base64"));
    return Buffer.concat([decipher.update(Buffer.from(m[3], "base64")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

function findStoreKey(s: Store, user: UserAccount): string | null {
  for (const [k, u] of Object.entries(s.users)) if (u.id === user.id) return k;
  return null;
}

export function setByok(user: UserAccount, byok: NonNullable<UserAccount["byok"]>): boolean {
  const s = load();
  const key = findStoreKey(s, user);
  const u = key ? s.users[key] : undefined;
  if (!u) return false;
  u.byok = byok;
  save(s);
  return true;
}

export function clearByok(user: UserAccount): boolean {
  const s = load();
  const key = findStoreKey(s, user);
  const u = key ? s.users[key] : undefined;
  if (!u) return false;
  delete u.byok;
  save(s);
  return true;
}

export function userFromSessionToken(token: string | undefined): UserAccount | null {
  if (!token?.startsWith("v2.")) return null;
  const m = /^v2\.(.*?)\.(\d+)\.([0-9a-f]{64})$/.exec(token);
  if (!m) return null;
  const [, id, expStr, sig] = m;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return null;
  const expect = createHmac("sha256", sessionSecret()).update(`v2.${id}.${expStr}`).digest("hex");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expect, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  // find user by id (usernames are the store key; id lookup is rare — fine at this scale)
  for (const u of Object.values(load().users)) if (u.id === id) return u;
  return null;
}
