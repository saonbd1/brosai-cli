import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { readConfig, writeConfig } from "./config.ts";

export const VERSION = "0.6.59";
const REPO = "saonbd1/brosai-cli";
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

interface LatestRelease { tag_name?: string }

async function fetchLatestTag(): Promise<string | null> {
  // /releases/latest 302-redirects to the tag — no API rate limit.
  try {
    const res = await fetch(`https://github.com/${REPO}/releases/latest`, {
      redirect: "manual",
      headers: { "user-agent": "brosai" },
      signal: AbortSignal.timeout(8_000),
    });
    const loc = res.headers.get("location") ?? "";
    const m = /\/releases\/tag\/(v*[\d.]+[\w.-]*)/.exec(loc);
    if (m) return m[1].replace(/^v+/, "");
  } catch {}
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { "user-agent": "brosai", accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const d = (await res.json()) as LatestRelease;
    return d.tag_name?.replace(/^v+/, "") ?? null;
  } catch { return null; }
}

function cmpVer(a: string, b: string): number {
  // Tolerate a leading "v" (or "vv" from a mistyped release) on either side —
  // otherwise "v0" parses as NaN and the major version is silently ignored.
  const parse = (v: string) => v.trim().replace(/^v+/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pa = parse(a), pb = parse(b);
  for (let i = 0; i < 3; i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d; }
  return 0;
}

/**
 * Check for a newer release at most once per 24h (cached in config).
 * Returns the newer version string, or null. Never throws.
 */
export async function pendingUpdate(): Promise<string | null> {
  let cfg: ReturnType<typeof readConfig>;
  try { cfg = readConfig(); } catch { return null; }
  const now = Date.now();
  if (cfg.updateCheck?.lastCheck && now - Date.parse(cfg.updateCheck.lastCheck) < CHECK_INTERVAL_MS) {
    return cfg.updateCheck.latest && cmpVer(cfg.updateCheck.latest, VERSION) > 0 ? cfg.updateCheck.latest : null;
  }
  const latest = await fetchLatestTag();
  if (latest == null) {
    // Don't cache failures for 24h — retry on next launch instead.
    cfg.updateCheck = { lastCheck: new Date(now - CHECK_INTERVAL_MS + 60_000).toISOString(), latest: cfg.updateCheck?.latest };
  } else {
    cfg.updateCheck = { lastCheck: new Date(now).toISOString(), latest };
  }
  writeConfig(cfg);
  return latest && cmpVer(latest, VERSION) > 0 ? latest : null;
}

/** The file `brosai update` may replace: only a compiled brosai binary — never node/bun running source. */
export function updateTarget(execPath: string = process.execPath): string | null {
  const base = execPath.split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, "");
  if (base === "node" || base === "bun" || base === "nodejs") return null;
  return execPath;
}

const fmtSize = (n: number) => (n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);

const IDLE_TIMEOUT_MS = 60_000;
const MAX_DOWNLOAD_ATTEMPTS = 4;

/**
 * Download with a live progress line on TTY; returns the bytes.
 * Aborts only when the connection stalls (60s without data) — slow but steady
 * links are fine. On failure, retries with a Range header to resume where it
 * stopped (GitHub release assets support ranges; servers that ignore Range
 * get a clean restart).
 */
async function downloadWithProgress(url: string): Promise<Buffer> {
  const tty = Boolean(process.stdout.isTTY);
  const chunks: Uint8Array[] = [];
  let got = 0, total = 0, lastDraw = 0;
  const draw = () => {
    if (!tty || Date.now() - lastDraw <= 250) return;
    lastDraw = Date.now();
    const pct = total ? ` ${Math.round((got / total) * 100)}%` : "";
    process.stdout.write(`\r  downloading… ${fmtSize(got)}${total ? ` / ${fmtSize(total)}` : ""}${pct}   `);
  };
  for (let attempt = 1; ; attempt++) {
    const ac = new AbortController();
    let idle: ReturnType<typeof setTimeout> | undefined;
    const bump = () => { if (idle) clearTimeout(idle); idle = setTimeout(() => ac.abort(), IDLE_TIMEOUT_MS); };
    try {
      bump();
      const headers: Record<string, string> = {};
      if (got > 0) headers.range = `bytes=${got}-`;
      const res = await fetch(url, { headers, signal: ac.signal });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      if (got > 0 && res.status !== 206) { chunks.length = 0; got = 0; total = 0; }
      const len = Number(res.headers.get("content-length")) || 0;
      if (len) total = got + len;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bump();
        chunks.push(value);
        got += value.length;
        draw();
      }
      if (tty) process.stdout.write("\n");
      return Buffer.concat(chunks);
    } catch (e) {
      if (attempt >= MAX_DOWNLOAD_ATTEMPTS) throw e;
      if (tty) process.stdout.write(`\n  download interrupted (${e instanceof Error ? e.message : String(e)}) — resuming (${attempt}/${MAX_DOWNLOAD_ATTEMPTS - 1})…\n`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    } finally {
      if (idle) clearTimeout(idle);
    }
  }
}

/**
 * Windows can't overwrite a running exe. Download to <exe>.new, then spawn a
 * detached helper that retries the swap until the exe is unlocked — a killed
 * or closed brosai releases the lock immediately, so force-close works too.
 * Retries for ~15min so the user can close brosai whenever convenient, then
 * relaunches (default: `brosai web`).
 */
function scheduleWindowsSwap(target: string, tag: string, relaunch: { args: string[]; cwd: string }): void {
  const cmdPath = `${target}.update.cmd`;
  // Args after "update" (usually none) are forwarded to the relaunched shell;
  // bare `brosai update` reopens the web dashboard.
  const argStr = relaunch.args.length
    ? relaunch.args.map((a) => `"${a.replace(/"/g, "")}"`).join(" ")
    : "web";
  const script = [
    "@echo off",
    "setlocal",
    `set "TARGET=${target}"`,
    `set "NEW=%TARGET%.new"`,
    `set "LOG=%TARGET%.update.log"`,
    `set "CWD=${relaunch.cwd}"`,
    `set "ARGS=${argStr}"`,
    `echo %DATE% %TIME% updater started for brosai v${tag} >> "%LOG%"`,
    "set TRY=0",
    ":retry",
    'move /y "%NEW%" "%TARGET%" >>"%LOG%" 2>&1',
    "if not errorlevel 1 goto ok",
    "set /a TRY+=1",
    "if %TRY% GEQ 450 goto fail",
    "timeout /t 2 /nobreak >nul",
    "goto retry",
    ":ok",
    `echo %DATE% %TIME% updated to v${tag} >> "%LOG%"`,
    'start "" /D "%CWD%" "%TARGET%" %ARGS%',
    'del "%~f0" >nul 2>&1',
    "exit /b 0",
    ":fail",
    'echo %DATE% %TIME% FAILED - brosai still running; rename "%NEW%" manually >> "%LOG%"',
    'del "%~f0" >nul 2>&1',
    "",
  ].join("\r\n");
  writeFileSync(cmdPath, script);
  spawn("cmd.exe", ["/c", cmdPath], { detached: true, stdio: "ignore", windowsHide: true }).unref();
}

/** Verify the downloaded binary against the release's SHA256SUMS asset. */
async function verifyChecksum(base: string, asset: string, buf: Buffer): Promise<void> {
  let sums: string;
  try {
    const res = await fetch(`${base}/SHA256SUMS`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    sums = await res.text();
  } catch {
    console.log("  no SHA256SUMS asset — skipping checksum verification");
    return;
  }
  const line = sums.split("\n").find((l) => l.trimEnd().endsWith(`  ${asset}`) || l.trimEnd().endsWith(` *${asset}`));
  if (!line) throw new Error(`SHA256SUMS has no entry for ${asset}`);
  const want = line.trim().split(/\s+/)[0].toLowerCase();
  const got = createHash("sha256").update(buf).digest("hex");
  if (got !== want) throw new Error(`checksum mismatch for ${asset}: expected ${want}, got ${got}`);
  console.log("  sha256 verified");
}

/** Download and install the latest release binary over the running executable. */
export async function selfUpdate(): Promise<string> {
  if (!updateTarget()) return "running from source — update with: git pull (or reinstall the release binary)";
  if (process.platform === "darwin") return "no prebuilt macOS binary is published; update from source with: git pull";
  const tag = await fetchLatestTag();
  if (!tag) throw new Error("could not fetch latest release");
  if (cmpVer(tag, VERSION) <= 0) return `already up to date (v${VERSION})`;
  const asset = process.platform === "win32" ? "brosai.exe" : "brosai-linux";
  const url = `https://github.com/${REPO}/releases/download/v${tag}/${asset}`;
  // argv[1] inside a bun-compiled binary is the virtual /$bunfs/root path — execPath is the real exe.
  const target = resolve(updateTarget()!);
  console.log(`updating brosai v${VERSION} -> v${tag}`);
  console.log(`  downloading ${asset} from github releases`);
  const buf = await downloadWithProgress(url);
  await verifyChecksum(url.replace(/\/[^/]+$/, ""), asset, buf);
  console.log(`  downloaded ${fmtSize(buf.length)} — installing to ${target}`);
  // Args that followed `brosai update` are forwarded to the relaunched shell.
  const relaunch = { args: process.argv[2] === "update" ? process.argv.slice(3) : [], cwd: process.cwd() };
  if (process.platform === "win32") {
    const tmp = target + ".new";
    writeFileSync(tmp, buf);
    scheduleWindowsSwap(target, tag, relaunch);
    return `v${tag} ready — brosai will now close, apply the update, and restart`;
  }
  const tmp = target + ".new";
  writeFileSync(tmp, buf, { mode: 0o755 });
  chmodSync(tmp, 0o755);
  try { renameSync(tmp, target); }
  catch {
    writeFileSync(target, buf, { mode: 0o755 });
  }
  try { spawn(target, relaunch.args, { detached: true, stdio: "inherit", cwd: relaunch.cwd }).unref(); } catch {}
  return `updated to v${tag} — restarting brosai…`;
}
