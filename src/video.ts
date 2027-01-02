// MiniMax H3 video generation on a Colab T4, driven by the `colab` CLI.
//
// Pipeline (all server-side, no browser-side secrets, no external LLM):
//   1. Expand the user's idea into an H3 prompt with a local template.
//   2. `colab new --gpu T4` — create a session (or reuse one that is alive).
//   3. Install ComfyUI + quantized H3 FL2VA weights (idempotent; skipped
//      when already present on the VM).
//   4. Start the ComfyUI server on the VM, submit the flattened T2V workflow.
//   5. Poll until the MP4 appears, then `colab download` it into
//      <workspace>/generated/videos/.
//
// The dashboard streams progress over /api/video/stream (SSE). Jobs are
// in-memory; a restart loses in-flight state, but a finished MP4 stays in
// the workspace. The H3 server itself can be started/stopped on demand via
// startH3Server()/stopH3Server() (dashboard "Start H3 server" button).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readConfig } from "./config.ts";

const execFileAsync = promisify(execFile);

export interface VideoJob {
  id: string;
  idea: string;
  status: "queued" | "enhancing" | "provisioning" | "installing" | "rendering" | "downloading" | "done" | "error";
  prompt?: string;
  session?: string;
  startedAt: number;
  updatedAt: number;
  progress?: string;
  error?: string;
  file?: string; // workspace-relative path of the finished MP4
  durationSec?: number;
}

export interface H3ServerState {
  running: boolean;
  session?: string;
  detail?: string;
}

const jobs = new Map<string, VideoJob>();
let activeJob: VideoJob | null = null;

const SESSION_NAME = process.env.BROS_H3_SESSION?.trim() || "h3-video";
const COLAB_BIN = process.env.BROS_COLAB_BIN?.trim() || "colab";

/* ---------------- HTTP transport (base URL + API key) ----------------
 * When BROS_H3_BASE_URL (+ BROS_H3_API_KEY) is set — or a provider named
 * "h3" has baseUrl/apiKey stored — renders go over plain HTTP to the
 * notebook's auth proxy (cells 4–5 of MiniMax-H3-Colab.ipynb) instead of
 * driving the `colab` CLI. The proxy requires
 * `Authorization: Bearer <key>`; videos are fetched via /view. */

function h3HttpConfig(): { baseUrl: string; apiKey: string } | null {
  const base = process.env.BROS_H3_BASE_URL?.trim();
  const key = process.env.BROS_H3_API_KEY?.trim();
  if (base && key) return { baseUrl: base.replace(/\/$/, ""), apiKey: key };
  try {
    const s = readConfig().providers.h3?.settings;
    if (s?.baseUrl?.trim() && s?.apiKey?.trim()) {
      return { baseUrl: s.baseUrl.trim().replace(/\/$/, ""), apiKey: s.apiKey.trim() };
    }
  } catch {}
  return null;
}

export function h3HttpConfigured(): boolean {
  return h3HttpConfig() !== null;
}

async function h3HttpFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const cfg = h3HttpConfig();
  if (!cfg) throw new Error("no H3 base URL + API key configured");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), init.method === "GET" && path.startsWith("/view") ? 600_000 : 120_000);
  try {
    return await fetch(`${cfg.baseUrl}${path}`, {
      ...init,
      signal: init.signal ?? ac.signal,
      headers: { authorization: `Bearer ${cfg.apiKey}`, ...(init.headers ?? {}) },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function h3HttpJson(path: string, init: RequestInit = {}): Promise<any> {
  const res = await h3HttpFetch(path, init);
  if (!res.ok) throw new Error(`H3 HTTP ${res.status} on ${path}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  return res.json();
}

async function h3HttpRender(prompt: string, signal?: AbortSignal): Promise<{ filename: string; buf: Buffer }> {
  const wf = buildPreviewWorkflow() as any;
  wf["131"].inputs.prompt = prompt;
  wf["156"].inputs.prompt = prompt;
  wf["129"].inputs.noise_seed = Math.floor(Math.random() * 1e9);
  wf["92"].inputs.filename_prefix = "video/H3_http";
  const resp = await h3HttpJson("/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: wf, client_id: "h3-dashboard" }),
    signal,
  });
  const pid = resp.prompt_id;
  if (!pid) throw new Error("H3 server did not return a prompt_id");
  const deadline = Date.now() + 45 * 60_000;
  let first = true;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("cancelled");
    if (!first) await new Promise((r) => setTimeout(r, 30_000));
    first = false;
    const h = await h3HttpJson(`/history/${pid}`).catch(() => ({}));
    const entry = h?.[pid];
    if (entry?.status?.completed) {
      const out = entry.outputs?.["92"]?.images?.[0];
      if (!out) throw new Error("render completed but no output video was reported");
      const qs = new URLSearchParams({ filename: out.filename, subfolder: out.subfolder ?? "", type: out.type ?? "output" });
      const res = await h3HttpFetch(`/view?${qs.toString()}`, { signal });
      if (!res.ok) throw new Error(`H3 download HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      return { filename: out.filename, buf };
    }
    if (entry?.status?.status_str === "error") {
      throw new Error("H3 render failed on the server: " + JSON.stringify(entry.status?.messages ?? []).slice(0, 240));
    }
  }
  throw new Error("render timed out after 45 min");
}

function setStatus(job: VideoJob, status: VideoJob["status"], progress?: string): void {
  job.status = status;
  if (progress !== undefined) job.progress = progress;
  job.updatedAt = Date.now();
  emit(job);
}

const subscribers = new Set<(job: VideoJob) => void>();
export function subscribeVideoJobs(fn: (job: VideoJob) => void): () => void {
  subscribers.add(fn);
  return () => { subscribers.delete(fn); };
}
function emit(job: VideoJob): void {
  for (const fn of subscribers) { try { fn(job); } catch {} }
}

export function listVideoJobs(): VideoJob[] {
  return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
}

export function getVideoJob(id: string): VideoJob | undefined {
  return jobs.get(id);
}

export function isVideoBusy(): boolean {
  return !!activeJob && !["done", "error"].includes(activeJob.status);
}

/** Expand a short idea into an H3-ready prompt. Purely local — no LLM needed.
 *  The user can also paste a full H3 prompt directly; if the idea already
 *  contains a timeline, it is passed through verbatim. */
export function enhancePrompt(idea: string): { prompt: string; via: string } {
  const text = idea.trim();
  if (/\[?\d+\s*s?-\s*\d/.test(text) || /timeline/i.test(text)) {
    return { prompt: text, via: "your prompt (passed through)" };
  }
  return { prompt: templatePrompt(text), via: "local template" };
}

function templatePrompt(idea: string): string {
  return `Photorealistic cinematic shot, natural lighting, shallow depth of field, gentle camera movement.\n\nScene overview: ${idea}.\n\nTimeline:\n[0s-1.5s] Wide establishing shot of the scene, slow push-in.\n[1.5s-3s] Closer view, the main subject in gentle motion.\n[3s-4.5s] Detail shot capturing texture and light.\n[4.5s-5s] Pull back to a calm final frame.\n\nCamera: smooth handheld drift, no cuts.\n\nAudio: soft ambient sounds matching the scene, no speech, no music.\n\nNo text, subtitles, logos or watermarks.`;
}

async function runColab(args: string[], timeoutMs: number, signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(COLAB_BIN, args, {
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    signal,
  });
}

/** Find a running session named SESSION_NAME, or create a fresh T4 one.
 *  Retries once on a 503 allocation failure (transient capacity / ToS gate). */
async function ensureSession(signal?: AbortSignal): Promise<string> {
  const { stdout } = await runColab(["sessions"], 60_000, signal);
  if (stdout.includes(`[${SESSION_NAME}]`)) return SESSION_NAME;
  try {
    await runColab(["new", "--gpu", "T4", "-s", SESSION_NAME], 180_000, signal);
  } catch (e) {
    if (!/HTTP 503/.test(e instanceof Error ? e.message : "")) throw e;
    await new Promise((r) => setTimeout(r, 30_000));
    await runColab(["new", "--gpu", "T4", "-s", SESSION_NAME], 180_000, signal);
  }
  return SESSION_NAME;
}

/** Check whether ComfyUI + H3 weights are already installed on the VM. */
async function checkInstalled(session: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const { stdout } = await runColab(
      ["ls", "-s", session, "content/ComfyUI/models/diffusion_models"], 60_000, signal);
    return stdout.includes("minimax_h3_fl2va_pruned_w6a8.safetensors");
  } catch {
    return false;
  }
}

// Python payloads run on the VM via `colab exec -f <local-file>`.
// We write them to a temp dir next to the workspace so the CLI can upload them.
let scriptSeq = 0;
function writeScript(dir: string, name: string, content: string): string {
  const p = join(dir, `${name}-${process.pid}-${++scriptSeq}.py`);
  writeFileSync(p, content);
  return p;
}

const INSTALL_SCRIPT = `
import os, subprocess, sys, time
BASE = "/content"
COMFY = os.path.join(BASE, "ComfyUI")
if not os.path.isdir(COMFY):
    subprocess.run(["git", "clone", "--depth", "1", "https://github.com/Comfy-Org/ComfyUI.git", COMFY], check=True, timeout=600)
subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--upgrade", "pip"], timeout=300)
subprocess.run([sys.executable, "-m", "pip", "install", "-r", os.path.join(COMFY, "requirements.txt")], check=True, timeout=1200)
from huggingface_hub import hf_hub_download
REPO = "Comfy-Org/MiniMax-H3"
FILES = {
    "diffusion_models/minimax_h3_fl2va_pruned_w6a8.safetensors": "models/diffusion_models",
    "text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors": "models/text_encoders",
    "vae/minimax_h3_video_vae_int8_convrot.safetensors": "models/vae",
    "vae/minimax_h3_audio_vae_fp32.safetensors": "models/vae",
    "loras/minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors": "models/loras",
    "latent_upscale_models/minimax_h3_latent_upscaler_3d_v1_bf16.safetensors": "models/latent_upscale_models",
}
for src, dest_rel in FILES.items():
    dest = os.path.join(COMFY, dest_rel); os.makedirs(dest, exist_ok=True)
    target = os.path.join(dest, os.path.basename(src))
    if os.path.isfile(target) and os.path.getsize(target) > 1_000_000:
        print("already have:", src, flush=True); continue
    print("downloading:", src, flush=True)
    hf_hub_download(repo_id=REPO, filename=src, local_dir=COMFY + "/_hf_cache")
    cached = os.path.join(COMFY, "_hf_cache", src)
    if os.path.isfile(cached): os.replace(cached, target)
print("INSTALL_DONE", flush=True)
`;

const START_COMFY_SCRIPT = `
import subprocess, time, urllib.request, json, sys, os
subprocess.run(["pkill", "-f", "main.py"], capture_output=True); time.sleep(2)
log = open("/tmp/comfy.log", "ab", buffering=0)
proc = subprocess.Popen(
    [sys.executable, "main.py", "--listen", "127.0.0.1", "--port", "8188",
     "--lowvram", "--use-pytorch-cross-attention"],
    cwd="/content/ComfyUI", stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
print("started pid", proc.pid, flush=True)
for i in range(60):
    try:
        with urllib.request.urlopen("http://127.0.0.1:8188/object_info", timeout=5) as r:
            print("UP after", i * 5, "s", flush=True); break
    except Exception: time.sleep(5)
else:
    print("FAILED to start ComfyUI", flush=True); sys.exit(1)
print("COMFY_UP", flush=True)
`;

function submitScript(prompt: string): string {
  // Upload the flattened workflow JSON alongside, then submit via API.
  // The Colab CLI connection occasionally drops mid-exec; the health check
  // makes a retry cheap and idempotent-ish (a duplicate submit just queues
  // a second render, which the poll loop tolerates).
  return `
import json, time, urllib.request
for attempt in range(3):
    try:
        with urllib.request.urlopen("http://127.0.0.1:8188/object_info", timeout=10) as r:
            assert r.status == 200
        break
    except Exception as e:
        print("comfy not ready yet:", repr(e)[:120], flush=True)
        time.sleep(10)
else:
    raise SystemExit("ComfyUI did not come up on the VM")
with open("/content/h3_t2v_preview.json") as f: api = json.load(f)
api["131"]["inputs"]["prompt"] = ${JSON.stringify(prompt)}
api["156"]["inputs"]["prompt"] = ${JSON.stringify(prompt)}
api["129"]["inputs"]["noise_seed"] = int(time.time()) % 10**9
api["92"]["inputs"]["filename_prefix"] = "video/H3_dash"
req = urllib.request.Request("http://127.0.0.1:8188/prompt",
    data=json.dumps({"prompt": api, "client_id": "h3-dash"}).encode(),
    headers={"Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=60) as r: print("SUBMITTED", json.load(r))
`;
}

const POLL_SCRIPT = `
import os, glob
# Only files this job produced (prefix H3_dash, created after job start).
for f in sorted(glob.glob("/content/ComfyUI/output/video/H3_dash*.mp4"), key=os.path.getmtime):
    print("FILE", f, round(os.path.getsize(f) / 1e6, 2), "MB")
print("POLL_DONE")
`;

/** Trim a colab-CLI failure to something readable in the dashboard. */
function shortError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  // Colab allocation failures carry a useful hint — surface it verbatim.
  if (/HTTP 503 while allocating/i.test(msg)) {
    return "Colab couldn't allocate a T4 (503) — open https://colab.research.google.com/ once to accept the ToS, then retry; or T4 capacity is temporarily full.";
  }
  const line = msg.split("\n").filter((l) => l.trim() && !l.includes("site-packages")).pop() ?? msg;
  return line.trim().slice(0, 240) || "job failed";
}

/** Submit a video job. Only one job runs at a time (the T4 is the bottleneck). */
export async function startVideoJob(
  idea: string,
  opts: { cwd: string; signal?: AbortSignal },
): Promise<VideoJob> {
  if (isVideoBusy()) throw new Error("a video job is already running");
  const job: VideoJob = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    idea,
    status: "queued",
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  jobs.set(job.id, job);
  activeJob = job;
  void runJob(job, opts).catch((e) => {
    job.error = shortError(e);
    setStatus(job, "error", job.error);
    if (activeJob === job) activeJob = null;
  });
  return job;
}

async function runJob(job: VideoJob, opts: { cwd: string; signal?: AbortSignal }): Promise<void> {
  const tmpDir = join(opts.cwd, ".brosai-video-tmp");
  mkdirSync(tmpDir, { recursive: true });
  const { signal } = opts;

  try {
    setStatus(job, "enhancing", "Expanding your idea into an H3 prompt…");
    const { prompt, via } = enhancePrompt(job.idea);
    job.prompt = prompt;
    setStatus(job, "enhancing", `Prompt ready via ${via}`);

    // HTTP path: base URL + API key configured — no colab CLI involved.
    if (h3HttpConfigured()) {
      const cfg = h3HttpConfig()!;
      job.session = cfg.baseUrl;
      setStatus(job, "rendering", `Submitting to ${cfg.baseUrl}…`);
      const { filename, buf } = await h3HttpRender(prompt, signal);
      setStatus(job, "downloading", `Downloaded ${filename} (${Math.round(buf.length / 1024)}KB) — saving…`);
      const outDir = join(opts.cwd, "generated", "videos");
      mkdirSync(outDir, { recursive: true });
      const localName = `h3-${job.id}.mp4`;
      writeFileSync(join(outDir, localName), buf);
      job.file = `generated/videos/${localName}`;
      job.durationSec = 5.17;
      setStatus(job, "done", "Done");
      return;
    }

    setStatus(job, "provisioning", `Starting a T4 session (${SESSION_NAME})…`);
    const session = await ensureSession(signal);
    job.session = session;

    if (!(await checkInstalled(session, signal))) {
      setStatus(job, "installing", "Installing ComfyUI + H3 weights (~37 GB, a few minutes)…");
      const installFile = writeScript(tmpDir, "install", INSTALL_SCRIPT);
      await runColab(["exec", "-s", session, "-f", installFile, "--timeout", "0"], 30 * 60_000, signal);
    }

    // Upload the flattened workflow + start ComfyUI + submit.
    const workflowFile = join(tmpDir, "h3_t2v_preview.json");
    writeFileSync(workflowFile, JSON.stringify(buildPreviewWorkflow(), null, 1));
    await runColab(["upload", "-s", session, workflowFile, "/content/h3_t2v_preview.json"], 120_000, signal);
    const startFile = writeScript(tmpDir, "start-comfy", START_COMFY_SCRIPT);
    await runColab(["exec", "-s", session, "-f", startFile, "--timeout", "300"], 360_000, signal);

    // Snapshot existing H3_dash files first so the poll only accepts a new one.
    const beforeFile = writeScript(tmpDir, "poll-before", POLL_SCRIPT);
    const beforeOut = await runColab(["exec", "-s", session, "-f", beforeFile, "--timeout", "120"], 180_000, signal).catch(() => ({ stdout: "" }));
    const preExisting = new Set([...beforeOut.stdout.matchAll(/FILE\s+(\S+\.mp4)/g)].map((m) => m[1]));

    setStatus(job, "rendering", "Submitting to ComfyUI…");
    const submitFile = writeScript(tmpDir, "submit", submitScript(job.prompt));
    try {
      await runColab(["exec", "-s", session, "-f", submitFile, "--timeout", "120"], 180_000, signal);
    } catch (e) {
      // The Colab CLI connection can drop transiently; retry once before giving up.
      if (!/Connection was lost/.test(e instanceof Error ? e.message : "")) throw e;
      await runColab(["exec", "-s", session, "-f", submitFile, "--timeout", "120"], 180_000, signal);
    }

    // Poll until an MP4 appears (T4 renders take ~15-25 min). The poll only
    // lists H3_dash*.mp4 files, so a match means this job's render finished.
    const deadline = Date.now() + 45 * 60_000;
    let lastFile = "";
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("cancelled");
      await new Promise((r) => setTimeout(r, 30_000));
      const pollFile = writeScript(tmpDir, "poll", POLL_SCRIPT);
      const { stdout } = await runColab(["exec", "-s", session, "-f", pollFile, "--timeout", "120"], 180_000, signal).catch(() => ({ stdout: "" }));
      const matches = [...stdout.matchAll(/FILE\s+(\S+\.mp4)\s+([\d.]+) MB/g)]
        .filter((m) => !preExisting.has(m[1]));
      if (matches.length) {
        const newest = matches[matches.length - 1];
        lastFile = newest[1];
        setStatus(job, "rendering", `Render finished (${newest[2]} MB) — downloading…`);
        break;
      }
      setStatus(job, "rendering", "Rendering on T4… (polling every 30s)");
    }
    if (!lastFile) throw new Error("render timed out after 45 min");

    setStatus(job, "downloading", "Downloading the MP4 into the workspace…");
    const outDir = join(opts.cwd, "generated", "videos");
    mkdirSync(outDir, { recursive: true });
    const localName = `h3-${job.id}.mp4`;
    await runColab(["download", "-s", session, lastFile, join(outDir, localName)], 300_000, signal);
    job.file = `generated/videos/${localName}`;
    job.durationSec = 5.17;
    setStatus(job, "done", "Done");
  } finally {
    if (activeJob === job) activeJob = null;
  }
}

/** The flattened T2V workflow (built once from the official ComfyUI template,
 *  tuned for the T4: w6a8 checkpoint, turbo 4-step, context windows on,
 *  latent upscale off, 864×480 draft). Resolved relative to this module so it
 *  works from source and from the compiled binary. */
export function buildPreviewWorkflow(): Record<string, unknown> {
  const here = dirname(fileURLToPath(import.meta.url));
  const wf = JSON.parse(readFileSync(join(here, "video-workflow.json"), "utf8")) as Record<string, unknown>;
  return wf;
}

/** Health probe run on the VM: is ComfyUI answering on 127.0.0.1:8188? */
const HEALTH_SCRIPT = `
import urllib.request
try:
    with urllib.request.urlopen("http://127.0.0.1:8188/object_info", timeout=10) as r:
        print("COMFY_UP" if r.status == 200 else "COMFY_DOWN")
except Exception as e:
    print("COMFY_DOWN", repr(e)[:120])
`;

async function runScriptOnce(session: string, name: string, content: string, timeoutSec: number): Promise<string> {
  const tmp = join(process.cwd(), ".brosai-video-tmp");
  mkdirSync(tmp, { recursive: true });
  const file = writeScript(tmp, name, content);
  const { stdout } = await runColab(["exec", "-s", session, "-f", file, "--timeout", String(timeoutSec)], (timeoutSec + 60) * 1000);
  return stdout;
}

/** Is the H3 (ComfyUI) server running? HTTP mode probes the base URL;
 *  CLI mode probes the Colab session. */
export async function h3ServerStatus(): Promise<H3ServerState> {
  const cfg = h3HttpConfig();
  if (cfg) {
    try {
      await h3HttpJson("/object_info");
      return { running: true, session: cfg.baseUrl, detail: "H3 server answering at base URL" };
    } catch (e) {
      return { running: false, session: cfg.baseUrl, detail: shortError(e) };
    }
  }
  try {
    const { stdout } = await runColab(["sessions"], 60_000);
    if (!stdout.includes(`[${SESSION_NAME}]`)) {
      return { running: false, detail: "no Colab session — Start the H3 server to create one" };
    }
    const out = await runScriptOnce(SESSION_NAME, "health", HEALTH_SCRIPT, 60);
    if (out.includes("COMFY_UP")) {
      return { running: true, session: SESSION_NAME, detail: "ComfyUI answering on 127.0.0.1:8188" };
    }
    return { running: false, session: SESSION_NAME, detail: "session exists but ComfyUI is not running" };
  } catch (e) {
    return { running: false, detail: shortError(e) };
  }
}

/** Start the H3 server: create/reuse the T4 session, install weights if
 *  needed, and launch ComfyUI. Safe to call when already running.
 *  In HTTP mode the server is managed by the notebook itself — this just
 *  verifies reachability. */
export async function startH3Server(): Promise<H3ServerState> {
  const cfg = h3HttpConfig();
  if (cfg) {
    try {
      await h3HttpJson("/object_info");
      return { running: true, session: cfg.baseUrl, detail: "H3 server already reachable at base URL" };
    } catch {
      return { running: false, session: cfg.baseUrl, detail: "base URL unreachable — start cells 3–5 in the notebook" };
    }
  }
  try {
    const session = await ensureSession();
    if (!(await checkInstalled(session))) {
      await runScriptOnce(session, "install", INSTALL_SCRIPT, 30 * 60);
    }
    // Upload the workflow so the next Generate works without re-uploading.
    const tmp = join(process.cwd(), ".brosai-video-tmp");
    mkdirSync(tmp, { recursive: true });
    const wfFile = join(tmp, "h3_t2v_preview.json");
    writeFileSync(wfFile, JSON.stringify(buildPreviewWorkflow(), null, 1));
    await runColab(["upload", "-s", session, wfFile, "/content/h3_t2v_preview.json"], 120_000);
    await runScriptOnce(session, "start-comfy", START_COMFY_SCRIPT, 300);
    return { running: true, session, detail: "ComfyUI started (127.0.0.1:8188 on the VM)" };
  } catch (e) {
    return { running: false, detail: shortError(e) };
  }
}

/** Stop the ComfyUI process on the VM (the Colab session itself stays alive
 *  so weights remain installed for the next start). In HTTP mode there is no
 *  local control — the notebook owns the server. */
export async function stopH3Server(): Promise<H3ServerState> {
  if (h3HttpConfig()) {
    return { running: true, session: h3HttpConfig()!.baseUrl, detail: "HTTP mode: stop the server from the notebook (pkill -f main.py)" };
  }
  try {
    const { stdout } = await runColab(["sessions"], 60_000);
    if (!stdout.includes(`[${SESSION_NAME}]`)) {
      return { running: false, detail: "no Colab session" };
    }
    await runScriptOnce(SESSION_NAME, "stop-comfy", `import subprocess\nsubprocess.run(["pkill", "-f", "main.py"])\nprint("STOPPED")`, 60);
    return { running: false, session: SESSION_NAME, detail: "ComfyUI stopped (session kept for next start)" };
  } catch (e) {
    return { running: false, detail: shortError(e) };
  }
}
