// Video (MiniMax H3) backend checks: the local prompt expander and the
// embedded flattened workflow. No LLM involved. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";

const { enhancePrompt, buildPreviewWorkflow } = await import("../src/video.ts");

test("enhancePrompt: expands a short idea into a structured H3 prompt", () => {
  const { prompt, via } = enhancePrompt("a red kite over a meadow at sunset");
  assert.match(prompt, /Scene overview: a red kite over a meadow at sunset/);
  assert.match(prompt, /\[0s-1\.5s\]/);
  assert.match(prompt, /Audio:/);
  assert.match(prompt, /No text, subtitles/);
  assert.equal(via, "local template");
});

test("enhancePrompt: passes a full H3 prompt through verbatim", () => {
  const full = "Cinematic, 35mm. Timeline:\n[0s-2s] Drone over dunes.\n[2s-4s] Close-up.\nAudio: wind.";
  const { prompt, via } = enhancePrompt(full);
  assert.equal(prompt, full);
  assert.match(via, /passed through/);
});

test("buildPreviewWorkflow: T4-tuned flattened workflow", () => {
  const wf = buildPreviewWorkflow() as Record<string, any>;
  assert.equal(wf["127"].class_type, "UNETLoader");
  assert.equal(wf["127"].inputs.unet_name, "minimax_h3_fl2va_pruned_w6a8.safetensors");
  assert.equal(wf["128"].inputs.clip_name, "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors");
  // turbo 4-step LoRA on, 4 steps, context windows on, latent upscale off
  assert.equal(wf["139"].inputs.value, true);
  assert.equal(wf["138"].inputs.value, 4);
  assert.equal(wf["162"].inputs.value, false);
  assert.equal(wf["115"].inputs.megapixels, 0.4);
  assert.equal(wf["92"].inputs.format, "auto");
  // every ["id", slot] reference resolves to a node in the workflow
  const ids = new Set(Object.keys(wf));
  for (const [id, node] of Object.entries(wf)) {
    for (const v of Object.values((node as any).inputs ?? {})) {
      if (Array.isArray(v) && typeof v[0] === "string" && /^\d+$/.test(v[0])) {
        assert.ok(ids.has(v[0]), `node ${id} references missing node ${v[0]}`);
      }
    }
  }
});
