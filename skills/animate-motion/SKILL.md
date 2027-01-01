---
name: animate-motion
description: Render deterministic 2D/SVG motion graphics into MP4, WebM, or GIF via the animate_motion tool. Use when the user asks for an animation, motion graphic, animated chart, kinetic text reveal, UI card animation, or short video/GIF clip.
---

# Motion Graphics & Animation Skill (`animate_motion`)

Use the `animate_motion` tool whenever the user asks to generate an animation, motion graphic, animated chart, kinetic text reveal, UI card animation, or short video/GIF clip. The tool renders frames in headless Chromium and assembles them with ffmpeg — it requires a Chromium binary and `ffmpeg` on PATH, and takes ~10–60s. Outputs must stay inside the workspace.

## 1. Template Selection Strategy

Always prefer a **built-in template** over `custom` when the request fits one of the five presets:

1. **`bouncing_ball`**
   - **Use for:** Physics demonstrations, bouncing objects, squash-and-stretch examples, playful loading/intro loops.
   - **Key props (`ball`):** `bounces` (1–10, default `3`), `restitution` (0.3–0.85, default `0.65`), `squashFactor` (0–0.45, default `0.25`), `ballColor`, `floorColor`, `backgroundColor`.

2. **`kinetic_text`**
   - **Use for:** Title cards, bold announcements, quote reveals, hook slides, social/video intros.
   - **Key props (`text`):** `headline` (required), `subheadline`, `accentColor`, `textColor`, `backgroundColor`, `durationSeconds` (default `2.6`).

3. **`chart_reveal`**
   - **Use for:** Animated bar charts, metric comparisons, growth highlights, KPI reveals.
   - **Key props (`chart`):** `title`, `items` (`[{ label, value, color? }]`, 2–8 items), `unit` (e.g. `"%"`, `"$"`), `backgroundColor`, `durationSeconds` (default `2.8`).

4. **`spring_card`**
   - **Use for:** Feature callouts, notification badges, product stat cards, UI pop-in demos.
   - **Key props (`card`):** `badge`, `title` (required), `body`, `metric`, `accentColor`, `backgroundColor`, `durationSeconds` (default `2.5`).

5. **`ticking_clock`**
   - **Use for:** A pendulum wall clock ticking in real time — analog dial with a springy stepping second hand, swinging pendulum, flipping escapement, and a digital readout. Default output is silent (video only); there is no audio track.
   - **Key props (`clock`):** `durationSeconds` (default `10`, 2–60), `startTime` (`"HH:MM:SS"`, default `"10:10:30"`), `tickDurationSeconds` (default `0.18`), `swingDegrees` (default `15`), `showDigital` (default `true`), `accentColor`, `faceColor`, `backgroundColor`.
   - **Note:** the clock is portrait (480×640 dial). For vertical output use `width: 720, height: 1080`; for landscape keep the default `800x450` — the clock is centered and scaled to fit.

6. **`custom`**
   - **Use for:** Custom vector illustrations, multi-step diagrams, waveforms, or bespoke motion graphics not covered above.
   - **Strict Rules for `custom.html`:**
     - Must be a complete, self-contained HTML document with zero external network requests (no CDN scripts/fonts).
     - Must set `window.__TOTAL_DURATION__ = <positive number in seconds>`.
     - Must define `window.__renderAt = (tSeconds) => { ... }` that deterministically updates the DOM/SVG/Canvas for any timestamp `tSeconds` from `0` to `window.__TOTAL_DURATION__`.
     - **Never** rely on `requestAnimationFrame`, `setTimeout`, or CSS keyframe clocks — everything must be driven purely by `tSeconds`.

## 2. Format & Dimension Defaults

- **Default format:** `"mp4"` (H.264, universal playback). Use `"gif"` only if the user asks for an inline/looping image, or `"webm"` when `"transparent"` background is requested.
- **Default resolution:** `800x450` (16:9) for general graphics; use `1080x1080` (square) or `1080x1920` (vertical) if the user specifies social formats.
- **Frame rate:** `30` fps by default; `60` fps only when ultra-smooth physics or fast motion is requested.
- **Output path:** give `outputPath` inside the workspace, e.g. `generated/clip.mp4`. Match the extension to `format` (`.mp4` / `.webm` / `.gif`).
- The tool lives in the deferred `media` group — load it first with `load_tools` (`["media"]` or `["animate_motion"]`).
