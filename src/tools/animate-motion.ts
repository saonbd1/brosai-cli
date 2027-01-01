// animate_motion: render deterministic 2D/SVG motion graphics into MP4 / WebM /
// GIF. Five built-in templates (bouncing_ball, kinetic_text, chart_reveal,
// spring_card, ticking_clock) plus a custom frame-stepped HTML/SVG fallback.
//
// How it works: each template builds a self-contained HTML page that exposes
// window.__TOTAL_DURATION__ and window.__renderAt(tSeconds). The page is
// loaded in headless Chromium, driven over the CDP WebSocket (global
// WebSocket in Node 22+, no dependencies), and screenshotted frame by frame;
// ffmpeg assembles the PNG sequence into the final clip.
//
// Node port of the original Bun draft: Bun.write / Bun.sleep / Bun.which /
// Bun.spawn / Bun.serve are replaced with node:fs/promises, setTimeout,
// spawnSync + PATH lookup, child_process.spawn, and a node:http port probe.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { ToolDef } from "./types.ts";

export interface BouncingBallProps {
  bounces?: number;
  restitution?: number;
  squashFactor?: number;
  ballColor?: string;
  floorColor?: string;
  backgroundColor?: string;
}

export interface KineticTextProps {
  headline: string;
  subheadline?: string;
  accentColor?: string;
  textColor?: string;
  backgroundColor?: string;
  durationSeconds?: number;
}

export interface ChartRevealItem {
  label: string;
  value: number;
  color?: string;
}

export interface ChartRevealProps {
  title?: string;
  items: ChartRevealItem[];
  unit?: string;
  textColor?: string;
  backgroundColor?: string;
  durationSeconds?: number;
}

export interface SpringCardProps {
  badge?: string;
  title: string;
  body?: string;
  metric?: string;
  accentColor?: string;
  backgroundColor?: string;
  durationSeconds?: number;
}

export interface CustomSceneProps {
  html: string;
}

export interface TickingClockProps {
  durationSeconds?: number;
  /** Wall-clock time shown at t=0, "HH:MM:SS" (24h). Defaults to a fixed 10:10:30. */
  startTime?: string;
  /** Seconds the second hand takes to spring to its next tick (default 0.18). */
  tickDurationSeconds?: number;
  /** Pendulum swing amplitude in degrees (default 15). */
  swingDegrees?: number;
  /** Show a digital HH:MM:SS readout under the clock (default true). */
  showDigital?: boolean;
  accentColor?: string;
  faceColor?: string;
  backgroundColor?: string;
}

export interface AnimateMotionInput {
  outputPath: string;
  template?: "bouncing_ball" | "kinetic_text" | "chart_reveal" | "spring_card" | "ticking_clock" | "custom";
  width?: number;
  height?: number;
  fps?: number;
  format?: "mp4" | "webm" | "gif";
  ball?: BouncingBallProps;
  text?: KineticTextProps;
  chart?: ChartRevealProps;
  card?: SpringCardProps;
  clock?: TickingClockProps;
  custom?: CustomSceneProps;
}

export interface AnimateMotionResult {
  success: boolean;
  outputPath: string;
  template: string;
  format: string;
  width: number;
  height: number;
  fps: number;
  totalFrames: number;
  durationSeconds: number;
}

export const animateMotionToolDefinition = {
  name: "animate_motion",
  description:
    "Render deterministic 2D/SVG motion graphics animations using built-in templates (bouncing_ball, kinetic_text, chart_reveal, spring_card, ticking_clock) or a custom frame-stepped HTML/SVG scene into MP4, WebM, or GIF.",
  parameters: {
    type: "object",
    properties: {
      outputPath: {
        type: "string",
        description: "Destination file path (e.g. './out/animation.mp4').",
      },
      template: {
        type: "string",
        enum: ["bouncing_ball", "kinetic_text", "chart_reveal", "spring_card", "ticking_clock", "custom"],
        description: "Motion template preset or 'custom' HTML/SVG scene.",
      },
      width: { type: "number", description: "Width in pixels (default 800)." },
      height: { type: "number", description: "Height in pixels (default 450)." },
      fps: { type: "number", description: "Frames per second (default 30)." },
      format: {
        type: "string",
        enum: ["mp4", "webm", "gif"],
        description: "Output format (default 'mp4').",
      },
      ball: {
        type: "object",
        description: "Props for template='bouncing_ball'.",
        properties: {
          bounces: { type: "number" },
          restitution: { type: "number" },
          squashFactor: { type: "number" },
          ballColor: { type: "string" },
          floorColor: { type: "string" },
          backgroundColor: { type: "string" },
        },
      },
      text: {
        type: "object",
        description: "Props for template='kinetic_text'.",
        properties: {
          headline: { type: "string" },
          subheadline: { type: "string" },
          accentColor: { type: "string" },
          textColor: { type: "string" },
          backgroundColor: { type: "string" },
          durationSeconds: { type: "number" },
        },
        required: ["headline"],
      },
      chart: {
        type: "object",
        description: "Props for template='chart_reveal'.",
        properties: {
          title: { type: "string" },
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                label: { type: "string" },
                value: { type: "number" },
                color: { type: "string" },
              },
              required: ["label", "value"],
            },
          },
          unit: { type: "string" },
          textColor: { type: "string" },
          backgroundColor: { type: "string" },
          durationSeconds: { type: "number" },
        },
        required: ["items"],
      },
      card: {
        type: "object",
        description: "Props for template='spring_card'.",
        properties: {
          badge: { type: "string" },
          title: { type: "string" },
          body: { type: "string" },
          metric: { type: "string" },
          accentColor: { type: "string" },
          backgroundColor: { type: "string" },
          durationSeconds: { type: "number" },
        },
        required: ["title"],
      },
      custom: {
        type: "object",
        description: "Props for template='custom'.",
        properties: {
          html: {
            type: "string",
            description:
              "Self-contained HTML defining window.__TOTAL_DURATION__ and window.__renderAt(tSeconds).",
          },
        },
        required: ["html"],
      },
      clock: {
        type: "object",
        description: "Props for template='ticking_clock'.",
        properties: {
          durationSeconds: { type: "number", description: "Clip length in seconds (default 10, min 2, max 60)." },
          startTime: { type: "string", description: 'Wall time shown at t=0 as "HH:MM:SS" (default "10:10:30").' },
          tickDurationSeconds: { type: "number", description: "How long the second hand springs to its next tick (default 0.18)." },
          swingDegrees: { type: "number", description: "Pendulum swing amplitude in degrees (default 15)." },
          showDigital: { type: "boolean", description: "Show a digital HH:MM:SS readout under the clock (default true)." },
          accentColor: { type: "string", description: "Second-hand / accent color (default '#c8402e')." },
          faceColor: { type: "string", description: "Dial face color (default '#f6ead2')." },
          backgroundColor: { type: "string", description: "Backdrop color (default '#14100c')." },
        },
      },
    },
    required: ["outputPath"],
  },
};

function escapeHtml(str: string): string {
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const IS_WIN = process.platform === "win32";

/** Resolve a bare command name against PATH (Windows: .exe/.cmd/.bat too). Returns null if not found. */
function which(cmd: string): string | null {
  if (isAbsolute(cmd) || cmd.includes("/") || cmd.includes("\\")) {
    try { if (statSync(cmd).isFile()) return cmd; } catch {}
    return null;
  }
  const pathDirs = (process.env.PATH || "").split(IS_WIN ? ";" : ":").filter(Boolean);
  const exts = IS_WIN ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const candidate = join(dir, cmd + ext);
      try { if (statSync(candidate).isFile()) return candidate; } catch {}
    }
  }
  return null;
}

function findChromiumBinary(): string {
  const candidates = [
    process.env.CHROME_BIN,
    "chromium",
    "chromium-browser",
    "google-chrome",
    "google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter(Boolean) as string[];

  for (const bin of candidates) {
    const resolved = which(bin);
    if (resolved) return resolved;
  }
  throw new Error("No Chromium/Chrome binary found. Install chromium or set CHROME_BIN.");
}

function buildBouncingBallHtml(width: number, height: number, raw: BouncingBallProps = {}): string {
  const bounces = Math.max(1, Math.min(10, Math.round(raw.bounces ?? 3)));
  const e = Math.max(0.2, Math.min(0.9, raw.restitution ?? 0.65));
  const maxSquash = Math.max(0, Math.min(0.45, raw.squashFactor ?? 0.25));
  const ballColor = raw.ballColor ?? "#3b82f6";
  const floorColor = raw.floorColor ?? "#334155";
  const bg = raw.backgroundColor ?? "#ffffff";

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px; background: ${bg}; overflow: hidden; }
    svg { display: block; width: ${width}px; height: ${height}px; }
  </style>
</head>
<body>
  <svg viewBox="0 0 ${width} ${height}" xmlns="http://w3.org">
    <defs>
      <radialGradient id="ballGrad" cx="35%" cy="30%" r="70%">
        <stop offset="0%" stop-color="#ffffff" stop-opacity="0.45" />
        <stop offset="35%" stop-color="${escapeHtml(ballColor)}" stop-opacity="1" />
        <stop offset="100%" stop-color="#0f172a" stop-opacity="0.35" />
      </radialGradient>
    </defs>
    <line x1="56" y1="${height - 56}" x2="${width - 56}" y2="${height - 56}" stroke="${escapeHtml(floorColor)}" stroke-width="3" stroke-linecap="round" />
    <ellipse id="shadow" cx="110" cy="${height - 52}" rx="26" ry="5" fill="rgba(15,23,42,0.22)" />
    <g id="ball-group">
      <circle cx="0" cy="0" r="26" fill="${escapeHtml(ballColor)}" />
      <circle cx="0" cy="0" r="26" fill="url(#ballGrad)" />
    </g>
  </svg>
  <script>
    const W = ${width}, H = ${height}, R = 26;
    const floorY = H - 56 - R;
    const startY = 72;
    const bounces = ${bounces};
    const e = ${e};
    const maxSquash = ${maxSquash};
    const g = 1850;

    const segments = [];
    let h = floorY - startY;
    let tCursor = 0;

    const t0 = Math.sqrt((2 * h) / g);
    segments.push({ type: "drop", tStart: 0, tEnd: t0, h });
    tCursor += t0;

    for (let i = 0; i < bounces; i++) {
      h = h * (e * e);
      const tBounce = 2 * Math.sqrt((2 * h) / g);
      segments.push({ type: "arc", tStart: tCursor, tEnd: tCursor + tBounce, h });
      tCursor += tBounce;
    }

    const totalDuration = tCursor + 0.35;
    window.__TOTAL_DURATION__ = totalDuration;

    window.__renderAt = (t) => {
      const clampedT = Math.max(0, Math.min(t, totalDuration));
      const progress = clampedT / totalDuration;
      const x = 110 + (W - 220) * (1 - Math.pow(1 - progress, 1.35));

      let y = floorY, scaleX = 1, scaleY = 1;
      for (const seg of segments) {
        if (clampedT >= seg.tStart && clampedT <= seg.tEnd) {
          const dt = clampedT - seg.tStart;
          if (seg.type === "drop") {
            y = startY + 0.5 * g * dt * dt;
          } else {
            const v0 = Math.sqrt(2 * g * seg.h);
            y = floorY - (v0 * dt - 0.5 * g * dt * dt);
          }
          const distToGround = floorY - y;
          const squashZone = 14;
          if (distToGround < squashZone) {
            const energyRatio = seg.h / (floorY - startY);
            const squash = (1 - distToGround / squashZone) * maxSquash * Math.sqrt(energyRatio);
            scaleX = 1 + squash;
            scaleY = 1 - squash;
            y += R * squash * 0.5;
          }
          break;
        }
      }

      const heightRatio = Math.max(0, 1 - (floorY - y) / (floorY - startY));
      const shadow = document.getElementById("shadow");
      shadow.setAttribute("cx", x.toFixed(2));
      shadow.setAttribute("rx", (10 + 18 * heightRatio).toFixed(2));
      shadow.setAttribute("opacity", (0.08 + 0.24 * heightRatio).toFixed(2));

      document.getElementById("ball-group").setAttribute(
        "transform",
        \`translate(\${x.toFixed(2)}, \${y.toFixed(2)}) scale(\${scaleX.toFixed(3)}, \${scaleY.toFixed(3)})\`
      );
    };
    window.__renderAt(0);
  </script>
</body>
</html>`;
}

function buildKineticTextHtml(width: number, height: number, raw: KineticTextProps): string {
  const words = raw.headline.trim().split(/\s+/);
  const subheadline = raw.subheadline ?? "";
  const accent = raw.accentColor ?? "#38bdf8";
  const textColor = raw.textColor ?? "#f8fafc";
  const bg = raw.backgroundColor ?? "#0f172a";
  const duration = Math.max(1.2, raw.durationSeconds ?? 2.6);
  const wordSpans = words
    .map(
      (w, idx) =>
        `<span class="word-wrap"><span class="word" data-idx="${idx}">${escapeHtml(w)}</span></span>`
    )
    .join(" ");
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px; background: ${bg}; color: ${textColor}; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; overflow: hidden; }
    .container { width: 82%; max-width: 920px; }
    .bar { height: 5px; width: 0px; background: ${escapeHtml(accent)}; border-radius: 99px; margin-bottom: 22px; }
    .headline { font-size: ${Math.round(Math.min(width * 0.068, 64))}px; font-weight: 800; line-height: 1.12; letter-spacing: -0.02em; }
    .word-wrap { display: inline-block; overflow: hidden; vertical-align: bottom; padding-bottom: 4px; }
    .word { display: inline-block; transform: translateY(115%); opacity: 0; }
    .sub { margin-top: 18px; font-size: ${Math.round(Math.min(width * 0.028, 24))}px; opacity: 0; transform: translateY(12px); color: #94a3b8; }
  </style>
</head>
<body>
  <div class="container">
    <div id="bar" class="bar"></div>
    <div class="headline">${wordSpans}</div>
    ${subheadline ? `<div id="sub" class="sub">${escapeHtml(subheadline)}</div>` : ""}
  </div>
  <script>
    window.__TOTAL_DURATION__ = ${duration};
    const words = Array.from(document.querySelectorAll(".word"));
    const bar = document.getElementById("bar");
    const sub = document.getElementById("sub");
    function easeOutCubic(x) { return 1 - Math.pow(1 - x, 3); }
    window.__renderAt = (t) => {
      const barP = easeOutCubic(Math.max(0, Math.min(1, t / 0.45)));
      bar.style.width = (84 * barP).toFixed(1) + "px";
      words.forEach((el, i) => {
        const start = 0.12 + i * 0.08;
        const p = easeOutCubic(Math.max(0, Math.min(1, (t - start) / 0.42)));
        el.style.transform = \`translateY(\${((1 - p) * 115).toFixed(2)}%)\`;
        el.style.opacity = p.toFixed(3);
      });
      if (sub) {
        const subStart = 0.25 + words.length * 0.08;
        const sp = easeOutCubic(Math.max(0, Math.min(1, (t - subStart) / 0.45)));
        sub.style.opacity = sp.toFixed(3);
        sub.style.transform = \`translateY(\${((1 - sp) * 14).toFixed(2)}px)\`;
      }
    };
    window.__renderAt(0);
  </script>
</body>
</html>`;
}

function buildChartRevealHtml(width: number, height: number, raw: ChartRevealProps): string {
  const items = raw.items.slice(0, 8);
  const maxVal = Math.max(1, ...items.map((i) => i.value));
  const unit = raw.unit ?? "";
  const title = raw.title ?? "";
  const textColor = raw.textColor ?? "#f8fafc";
  const bg = raw.backgroundColor ?? "#0f172a";
  const duration = Math.max(1.5, raw.durationSeconds ?? 2.8);
  const palette = ["#38bdf8", "#818cf8", "#34d399", "#fbbf24", "#f472b6", "#a78bfa"];
  const rowsHtml = items
    .map((item, idx) => {
      const color = item.color ?? palette[idx % palette.length];
      return `<div class="row"><div class="meta"><span class="label">${escapeHtml(item.label)}</span><span class="val" data-idx="${idx}">0${escapeHtml(unit)}</span></div><div class="track"><div class="fill" data-idx="${idx}" style="background:${escapeHtml(color)}"></div></div></div>`;
    })
    .join("");
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px; background: ${bg}; color: ${textColor}; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; overflow: hidden; }
    .card { width: 82%; max-width: 860px; }
    .title { font-size: 26px; font-weight: 700; margin-bottom: 24px; opacity: 0; }
    .row { margin-bottom: 16px; }
    .meta { display: flex; justify-content: space-between; font-size: 16px; font-weight: 600; margin-bottom: 6px; }
    .track { width: 100%; height: 18px; background: rgba(148,163,184,0.18); border-radius: 99px; overflow: hidden; }
    .fill { height: 100%; width: 0%; border-radius: 99px; }
  </style>
</head>
<body>
  <div class="card">
    ${title ? `<div id="title" class="title">${escapeHtml(title)}</div>` : ""}
    ${rowsHtml}
  </div>
  <script>
    window.__TOTAL_DURATION__ = ${duration};
    const data = ${JSON.stringify(items.map((i) => i.value))};
    const maxVal = ${maxVal};
    const unit = ${JSON.stringify(unit)};
    const fills = Array.from(document.querySelectorAll(".fill"));
    const vals = Array.from(document.querySelectorAll(".val"));
    const titleEl = document.getElementById("title");
    function easeOutQuart(x) { return 1 - Math.pow(1 - x, 4); }
    window.__renderAt = (t) => {
      if (titleEl) {
        titleEl.style.opacity = Math.min(1, t / 0.35).toFixed(3);
      }
      data.forEach((target, i) => {
        const start = 0.15 + i * 0.1;
        const p = easeOutQuart(Math.max(0, Math.min(1, (t - start) / 0.95)));
        const pct = (target / maxVal) * 100 * p;
        fills[i].style.width = pct.toFixed(2) + "%";
        const currentVal = target * p;
        const formatted = Number.isInteger(target) ? Math.round(currentVal) : currentVal.toFixed(1);
        vals[i].textContent = formatted + unit;
      });
    };
    window.__renderAt(0);
  </script>
</body>
</html>`;
}

function buildSpringCardHtml(width: number, height: number, raw: SpringCardProps): string {
  const accent = raw.accentColor ?? "#3b82f6";
  const bg = raw.backgroundColor ?? "#0f172a";
  const duration = Math.max(1.4, raw.durationSeconds ?? 2.5);
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px; background: ${bg}; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; overflow: hidden; }
    .panel { width: 68%; max-width: 560px; padding: 34px 38px; background: #1e293b; border: 1px solid rgba(148,163,184,0.22); border-radius: 22px; box-shadow: 0 24px 60px rgba(0,0,0,0.45); color: #f8fafc; transform-origin: center center; }
    .badge { display: inline-block; padding: 5px 12px; border-radius: 99px; background: ${escapeHtml(accent)}26; color: ${escapeHtml(accent)}; font-size: 13px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; margin-bottom: 14px; }
    .title { font-size: 30px; font-weight: 800; line-height: 1.2; margin: 0 0 10px 0; }
    .body { font-size: 17px; line-height: 1.5; color: #cbd5e1; margin: 0; }
    .metric { margin-top: 20px; font-size: 40px; font-weight: 800; color: ${escapeHtml(accent)}; }
  </style>
</head>
<body>
  <div id="panel" class="panel">
    ${raw.badge ? `<span class="badge">${escapeHtml(raw.badge)}</span>` : ""}
    <h1 class="title">${escapeHtml(raw.title)}</h1>
    ${raw.body ? `<p class="body">${escapeHtml(raw.body)}</p>` : ""}
    ${raw.metric ? `<div class="metric">${escapeHtml(raw.metric)}</div>` : ""}
  </div>
  <script>
    window.__TOTAL_DURATION__ = ${duration};
    const panel = document.getElementById("panel");
    // Critically/underdamped spring response
    function spring(t) {
      if (t <= 0) return 0;
      const omega = 11.5;
      const zeta = 0.58;
      const wd = omega * Math.sqrt(1 - zeta * zeta);
      return 1 - Math.exp(-zeta * omega * t) * (Math.cos(wd * t) + (zeta * omega / wd) * Math.sin(wd * t));
    }
    window.__renderAt = (t) => {
      const s = spring(t);
      const scale = 0.72 + 0.28 * s;
      const translateY = (1 - s) * 48;
      const opacity = Math.max(0, Math.min(1, t / 0.22));
      panel.style.opacity = opacity.toFixed(3);
      panel.style.transform = \`translateY(\${translateY.toFixed(2)}px) scale(\${scale.toFixed(4)})\`;
    };
    window.__renderAt(0);
  </script>
</body>
</html>`;
}

function buildTickingClockHtml(width: number, height: number, raw: TickingClockProps = {}): string {
  const duration = Math.max(2, Math.min(60, raw.durationSeconds ?? 10));
  const startTime = raw.startTime ?? "10:10:30";
  const tickDur = Math.max(0.05, Math.min(0.6, raw.tickDurationSeconds ?? 0.18));
  const swing = Math.max(4, Math.min(28, raw.swingDegrees ?? 15));
  const showDigital = raw.showDigital ?? true;
  const accent = raw.accentColor ?? "#c8402e";
  const face = raw.faceColor ?? "#f6ead2";
  const bg = raw.backgroundColor ?? "#14100c";
  // Dial stays a fixed 480x640 viewBox; the SVG is centered and scaled to fit.
  const scale = Math.min(width / 520, height / 700);
  const svgW = Math.round(480 * scale), svgH = Math.round(640 * scale);
  const offX = Math.round((width - svgW) / 2), offY = Math.round((height - svgH) / 2);

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px; background: ${bg}; overflow: hidden; }
    .stage { position: absolute; left: ${offX}px; top: ${offY}px; width: ${svgW}px; height: ${svgH}px; }
    svg { display: block; width: ${svgW}px; height: ${svgH}px; }
    .digital {
      position: absolute; left: 50%; top: ${offY + svgH + 14}px; transform: translateX(-50%);
      font-family: ui-monospace, Menlo, Consolas, monospace; font-weight: 700;
      font-size: ${Math.round(Math.min(width * 0.045, 34))}px; letter-spacing: 0.06em;
      color: #f6ead2; background: rgba(0,0,0,0.35); border: 1px solid rgba(224,170,74,0.35);
      border-radius: 12px; padding: 8px 20px; white-space: nowrap;
      text-shadow: 0 0 14px rgba(245,201,107,0.45);
    }
    .digital .sec { color: #f5c96b; }
  </style>
</head>
<body>
  <div class="stage">
    <svg viewBox="0 0 480 640" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <radialGradient id="faceGrad" cx="50%" cy="42%" r="72%">
          <stop offset="0%" stop-color="#fdf6e3" />
          <stop offset="70%" stop-color="${escapeHtml(face)}" />
          <stop offset="100%" stop-color="#e6d3a8" />
        </radialGradient>
        <linearGradient id="woodGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#8a5426" />
          <stop offset="45%" stop-color="#6b3d18" />
          <stop offset="100%" stop-color="#4a2810" />
        </linearGradient>
        <linearGradient id="woodGrad2" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#7d4c22" />
          <stop offset="100%" stop-color="#4c2a10" />
        </linearGradient>
        <radialGradient id="bobGrad" cx="38%" cy="32%" r="80%">
          <stop offset="0%" stop-color="#ffe9a8" />
          <stop offset="45%" stop-color="#d99a2e" />
          <stop offset="100%" stop-color="#8a5a12" />
        </radialGradient>
        <clipPath id="caseClip"><rect x="122" y="356" width="236" height="252" rx="26" /></clipPath>
      </defs>

      <rect x="228" y="6" width="24" height="26" rx="8" fill="url(#woodGrad)" />
      <circle cx="240" cy="14" r="6" fill="#2c1a0a" />

      <circle cx="240" cy="240" r="208" fill="url(#woodGrad)" />
      <circle cx="240" cy="240" r="208" fill="none" stroke="#2c1a0a" stroke-width="3" opacity="0.55" />
      <circle cx="240" cy="240" r="192" fill="url(#faceGrad)" stroke="#b98d4a" stroke-width="2" />

      <g id="ticks"></g>
      <g id="numerals" font-family="Georgia, serif" font-weight="700" fill="#2a1c0e" text-anchor="middle"></g>
      <text x="240" y="178" text-anchor="middle" font-family="Georgia, serif" font-size="21" letter-spacing="4" fill="#6b4a1e">TICK &#183; TOCK</text>

      <g id="hourHand"><path d="M240 240 L232 268 L234 158 Q240 148 246 158 L248 268 Z" fill="#2a1c0e" /></g>
      <g id="minuteHand"><path d="M240 240 L234 264 L236 112 Q240 102 244 112 L246 264 Z" fill="#2a1c0e" /></g>
      <g id="secondHand">
        <line x1="240" y1="272" x2="240" y2="72" stroke="${escapeHtml(accent)}" stroke-width="3.5" stroke-linecap="round" />
        <circle cx="240" cy="276" r="11" fill="none" stroke="${escapeHtml(accent)}" stroke-width="3" />
        <circle cx="240" cy="240" r="4.5" fill="${escapeHtml(accent)}" />
      </g>
      <circle cx="240" cy="240" r="13" fill="url(#bobGrad)" stroke="#6b4210" stroke-width="2" />
      <circle cx="240" cy="240" r="4" fill="#4a2810" />

      <rect x="112" y="346" width="256" height="272" rx="30" fill="url(#woodGrad2)" />
      <rect x="122" y="356" width="236" height="252" rx="26" fill="#1c130a" />
      <g clip-path="url(#caseClip)">
        <rect x="122" y="356" width="236" height="252" fill="#241708" opacity="0.55" />
        <g id="pendulum">
          <line x1="240" y1="368" x2="240" y2="520" stroke="#c9a35a" stroke-width="5" stroke-linecap="round" />
          <circle cx="240" cy="522" r="30" fill="url(#bobGrad)" stroke="#6b4210" stroke-width="2" />
          <ellipse cx="229" cy="510" rx="9" ry="6" fill="rgba(255,255,255,0.5)" transform="rotate(-30 229 510)" />
        </g>
        <g id="escapement">
          <circle cx="240" cy="368" r="16" fill="none" stroke="#d9b25c" stroke-width="4" />
          <circle cx="240" cy="368" r="4" fill="#d9b25c" />
          <line x1="240" y1="352" x2="240" y2="384" stroke="#d9b25c" stroke-width="3" />
          <line x1="224" y1="368" x2="256" y2="368" stroke="#d9b25c" stroke-width="3" />
        </g>
      </g>
      <rect x="122" y="356" width="236" height="252" rx="26" fill="none" stroke="#3a2310" stroke-width="2" />
      <rect x="112" y="346" width="256" height="272" rx="30" fill="none" stroke="#2c1a0a" stroke-width="2" opacity="0.6" />
    </svg>
  </div>
  ${showDigital ? `<div class="digital" id="digital">--:--:<span class="sec" id="dSecs">--</span></div>` : ""}
  <script>
    const NS = "http://www.w3.org/2000/svg";
    const CX = 240, CY = 240;
    const ticksG = document.getElementById("ticks");
    const numsG = document.getElementById("numerals");
    for (let i = 0; i < 60; i++) {
      const a = (i * 6 * Math.PI) / 180, hour = i % 5 === 0;
      const r1 = hour ? 168 : 178, r2 = 186;
      const ln = document.createElementNS(NS, "line");
      ln.setAttribute("x1", (CX + r1 * Math.sin(a)).toFixed(2));
      ln.setAttribute("y1", (CY - r1 * Math.cos(a)).toFixed(2));
      ln.setAttribute("x2", (CX + r2 * Math.sin(a)).toFixed(2));
      ln.setAttribute("y2", (CY - r2 * Math.cos(a)).toFixed(2));
      ln.setAttribute("stroke", "#2a1c0e");
      ln.setAttribute("stroke-width", hour ? 5 : 2);
      ln.setAttribute("stroke-linecap", "round");
      ticksG.appendChild(ln);
    }
    for (let n = 1; n <= 12; n++) {
      const a = (n * 30 * Math.PI) / 180;
      const t = document.createElementNS(NS, "text");
      t.setAttribute("x", (CX + 138 * Math.sin(a)).toFixed(2));
      t.setAttribute("y", (CY - 138 * Math.cos(a) + 9).toFixed(2));
      t.setAttribute("font-size", "30");
      t.textContent = n;
      numsG.appendChild(t);
    }

    const startParts = ${JSON.stringify(startTime)}.split(":").map(Number);
    const startSec = ((startParts[0] || 10) % 24) * 3600 + (startParts[1] || 10) * 60 + (startParts[2] || 30);
    const TICK_DUR = ${tickDur};
    const SWING = ${swing};
    const hourHand = document.getElementById("hourHand");
    const minuteHand = document.getElementById("minuteHand");
    const secondHand = document.getElementById("secondHand");
    const pendulum = document.getElementById("pendulum");
    const escapement = document.getElementById("escapement");
    const digital = document.getElementById("digital");
    const dSecs = document.getElementById("dSecs");

    // Damped-spring step for the second hand: closed form, so __renderAt stays
    // deterministic and frame-rate independent. Overshoots once, then settles.
    function springStep(phase) {
      if (phase <= 0) return 0;
      if (phase >= 1) return 1;
      const zeta = 0.45, omega = 26;
      const wd = omega * Math.sqrt(1 - zeta * zeta);
      return 1 - Math.exp(-zeta * omega * phase) * (Math.cos(wd * phase) + (zeta * omega / wd) * Math.sin(wd * phase));
    }

    window.__TOTAL_DURATION__ = ${duration};
    window.__renderAt = (t) => {
      const total = startSec + t;
      const secs = total % 60, mins = (Math.floor(total / 60) % 60) + secs / 60;
      const hours = Math.floor(total / 3600) % 12 + mins / 60;

      hourHand.setAttribute("transform", \`rotate(\${(hours * 30).toFixed(4)} \${CX} \${CY})\`);
      minuteHand.setAttribute("transform", \`rotate(\${(mins * 6).toFixed(4)} \${CX} \${CY})\`);

      // Second hand: steps once per second with a springy overshoot.
      const wholeSec = Math.floor(secs);
      const phase = (secs - wholeSec) / TICK_DUR;
      const angle = (wholeSec - 1 + springStep(phase)) * 6;
      secondHand.setAttribute("transform", \`rotate(\${angle.toFixed(4)} \${CX} \${CY})\`);

      // Pendulum: 2-second period, one full swing per tick.
      pendulum.setAttribute("transform", \`rotate(\${(SWING * Math.sin(Math.PI * t)).toFixed(4)} 240 368)\`);

      // Escapement flips 18° each tick, alternating sides.
      escapement.setAttribute("transform", \`rotate(\${(wholeSec * 18).toFixed(1)} 240 368)\`);

      if (digital) {
        const pad = (n) => String(n).padStart(2, "0");
        const hh = Math.floor(total / 3600) % 24, mm = Math.floor(total / 60) % 60;
        digital.firstChild.textContent = pad(hh) + ":" + pad(mm) + ":";
        if (dSecs) dSecs.textContent = pad(wholeSec);
      }
    };
    window.__renderAt(0);
  </script>
</body>
</html>`;
}

class MinimalCDPClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (val: any) => void; reject: (err: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      let msg: any;
      try { msg = JSON.parse(String((event as MessageEvent).data)); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        } else {
          resolve(msg.result);
        }
      }
    });
    ws.addEventListener("close", () => {
      for (const { reject } of this.pending.values()) reject(new Error("CDP connection closed"));
      this.pending.clear();
    });
  }

  static connect(wsUrl: string): Promise<MinimalCDPClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.addEventListener("open", () => resolve(new MinimalCDPClient(ws)), { once: true });
      ws.addEventListener("error", () => reject(new Error("Failed to connect to Chromium CDP WebSocket")), { once: true });
    });
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (val: any) => void, reject });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { this.pending.delete(id); reject(e instanceof Error ? e : new Error(String(e))); }
    });
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitForDebuggerUrl(port: number, timeoutMs = 8000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = (await res.json()) as Array<{
          type: string;
          webSocketDebuggerUrl?: string;
        }>;
        const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      // Browser still booting
    }
    await sleep(60);
  }
  throw new Error("Timed out waiting for headless Chromium CDP endpoint.");
}

/** Grab a free TCP port by briefly binding an ephemeral HTTP server. */
function getFreePort(): Promise<number> {
  return new Promise((resolveP, rejectP) => {
    const server = createServer((req, res) => res.end(""));
    server.once("error", rejectP);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (typeof addr === "object" && addr) {
        const port = addr.port;
        server.close(() => resolveP(port));
      } else {
        server.close(() => rejectP(new Error("Could not determine free port")));
      }
    });
  });
}

/** Run a child process to completion; resolves with exit code, capturing stderr for diagnostics. */
function runProcess(cmd: string, args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolveP, rejectP) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let stderr = "";
    child.stderr?.on("data", (d) => { stderr += String(d); });
    child.on("error", rejectP);
    child.on("close", (code) => resolveP({ code: code ?? 1, stderr }));
  });
}

export async function runAnimateMotion(
  input: AnimateMotionInput
): Promise<AnimateMotionResult> {
  const width = input.width ?? 800;
  const height = input.height ?? 450;
  const fps = input.fps ?? 30;
  const format = input.format ?? "mp4";
  const template = input.template ?? "bouncing_ball";
  const resolvedOut = resolve(input.outputPath);
  const ffmpegBin = which("ffmpeg");
  if (!ffmpegBin) {
    throw new Error("ffmpeg binary not found in PATH.");
  }
  let html = "";
  let transparentBg = false;
  switch (template) {
    case "bouncing_ball":
      transparentBg = input.ball?.backgroundColor === "transparent";
      html = buildBouncingBallHtml(width, height, input.ball);
      break;
    case "kinetic_text":
      if (!input.text?.headline) throw new Error("kinetic_text requires text.headline.");
      transparentBg = input.text.backgroundColor === "transparent";
      html = buildKineticTextHtml(width, height, input.text);
      break;
    case "chart_reveal":
      if (!input.chart?.items?.length) throw new Error("chart_reveal requires chart.items.");
      transparentBg = input.chart.backgroundColor === "transparent";
      html = buildChartRevealHtml(width, height, input.chart);
      break;
    case "spring_card":
      if (!input.card?.title) throw new Error("spring_card requires card.title.");
      transparentBg = input.card.backgroundColor === "transparent";
      html = buildSpringCardHtml(width, height, input.card);
      break;
    case "ticking_clock":
      html = buildTickingClockHtml(width, height, input.clock);
      break;
    case "custom":
      html = input.custom?.html ?? "";
      transparentBg = true;
      if (!html.trim()) throw new Error("custom template requires custom.html.");
      break;
    default:
      throw new Error(`Unsupported template: ${template}`);
  }
  const workDir = await mkdtemp(join(tmpdir(), "brosai-anim-"));
  const htmlPath = join(workDir, "scene.html");
  const userDataDir = join(workDir, "chrome-profile");
  await writeFile(htmlPath, html, "utf8");
  const chromiumBin = findChromiumBinary();
  const cdpPort = await getFreePort();
  const browserProc: ChildProcess = spawn(
    chromiumBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      `--window-size=${width},${height}`,
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      htmlPath,
    ],
    { stdio: "ignore", windowsHide: true }
  );
  let cdp: MinimalCDPClient | null = null;
  try {
    const wsUrl = await waitForDebuggerUrl(cdpPort);
    cdp = await MinimalCDPClient.connect(wsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    if (transparentBg) {
      await cdp.send("Emulation.setDefaultBackgroundColorOverride", {
        color: { r: 0, g: 0, b: 0, a: 0 },
      });
    }
    for (let i = 0; i < 50; i++) {
      const check = await cdp.send("Runtime.evaluate", {
        expression:
          "typeof window.__renderAt === 'function' && typeof window.__TOTAL_DURATION__ === 'number'",
        returnByValue: true,
      });
      if (check?.result?.value === true) break;
      await sleep(40);
    }
    const durEval = await cdp.send("Runtime.evaluate", {
      expression: "window.__TOTAL_DURATION__",
      returnByValue: true,
    });
    const durationSeconds = Number(durEval?.result?.value);
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
      throw new Error("Scene did not define a valid positive window.__TOTAL_DURATION__.");
    }
    const totalFrames = Math.max(1, Math.ceil(durationSeconds * fps));
    for (let frame = 0; frame < totalFrames; frame++) {
      const t = frame / fps;
      await cdp.send("Runtime.evaluate", {
        expression: `window.__renderAt(${t})`,
      });
      const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
      });
      const frameFile = join(workDir, `frame_${String(frame).padStart(4, "0")}.png`);
      await writeFile(frameFile, Buffer.from(shot.data, "base64"));
    }
    await mkdir(dirname(resolvedOut), { recursive: true });
    const inputPattern = join(workDir, "frame_%04d.png");
    let ffmpegArgs: string[];
    if (format === "gif") {
      ffmpegArgs = [
        "-y",
        "-framerate",
        String(fps),
        "-i",
        inputPattern,
        "-vf",
        "split[s0][s1];[s0]palettegen=reserve_transparent=1[p];[s1][p]paletteuse",
        resolvedOut,
      ];
    } else if (format === "webm") {
      ffmpegArgs = [
        "-y",
        "-framerate",
        String(fps),
        "-i",
        inputPattern,
        "-c:v",
        "libvpx-vp9",
        "-pix_fmt",
        "yuva420p",
        "-crf",
        "24",
        "-b:v",
        "0",
        resolvedOut,
      ];
    } else {
      ffmpegArgs = [
        "-y",
        "-framerate",
        String(fps),
        "-i",
        inputPattern,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "18",
        "-movflags",
        "+faststart",
        resolvedOut,
      ];
    }
    const ff = await runProcess(ffmpegBin, ffmpegArgs);
    if (ff.code !== 0) {
      throw new Error(`FFmpeg failed (code ${ff.code}): ${ff.stderr.slice(-1500)}`);
    }
    return {
      success: true,
      outputPath: resolvedOut,
      template,
      format,
      width,
      height,
      fps,
      totalFrames,
      durationSeconds: Number(durationSeconds.toFixed(3)),
    };
  } finally {
    cdp?.close();
    if (!browserProc.killed) browserProc.kill();
    await new Promise<void>((r) => browserProc.once("exit", () => r()));
    // Chromium may still hold profile files (e.g. Network/Reporting and NEL on
    // Windows) for a moment after exit; retry the temp-dir cleanup a few times.
    for (let attempt = 0; attempt < 6; attempt++) {
      try { await rm(workDir, { recursive: true, force: true }); break; }
      catch { await sleep(250); }
    }
  }
}

export const ANIMATE_MOTION_TOOLS: ToolDef[] = [
  {
    name: "animate_motion",
    group: "media",
    description:
      "Render a deterministic 2D/SVG motion-graphics clip (MP4/WebM/GIF) from a built-in template — bouncing_ball, kinetic_text, chart_reveal, spring_card, ticking_clock — or a custom frame-stepped HTML/SVG scene (window.__renderAt(t) + window.__TOTAL_DURATION__). Requires a Chromium binary and ffmpeg. Output is written inside the workspace; takes ~10-60s.",
    parameters: animateMotionToolDefinition.parameters,
    async execute(args: any, ctx: { cwd: string; signal?: AbortSignal }): Promise<{ ok: boolean; output: string }> {
      if (!args?.outputPath) return { ok: false, output: "animate_motion requires outputPath" };
      const rel = String(args.outputPath).replace(/\\/g, "/");
      const ext = extname(rel).toLowerCase();
      if (ext && ![".mp4", ".webm", ".gif"].includes(ext)) {
        return { ok: false, output: `animate_motion output must be .mp4, .webm or .gif (got ${ext})` };
      }
      try {
        const result = await runAnimateMotion({ ...args, outputPath: resolve(ctx.cwd, rel) });
        return {
          ok: true,
          output:
            `Rendered ${result.template} → ${result.outputPath} ` +
            `(${result.width}x${result.height}, ${result.fps}fps, ${result.totalFrames} frames, ${result.durationSeconds}s, ${result.format})`,
        };
      } catch (e) {
        return { ok: false, output: `animate_motion failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    },
  },
];
