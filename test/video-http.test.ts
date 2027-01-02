// HTTP transport checks for the H3 video backend: when BROS_H3_BASE_URL +
// BROS_H3_API_KEY are set, renders go over HTTP with a Bearer key (no colab
// CLI). Runs against a local mock ComfyUI server. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME_DIR = mkdtempSync(join(tmpdir(), "brosai-video-http-home-"));
process.env.BROS_DIR = HOME_DIR;
process.env.BROS_CONFIG_PATH = join(HOME_DIR, "config.json");

let server: Server;
let lastAuth = "";
let lastPrompt: any = null;

test("HTTP mode: submit -> poll -> download with Bearer auth", async (t) => {
  server = createServer((req, res) => {
    lastAuth = req.headers.authorization ?? "";
    if (req.url === "/object_info") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    if (req.url === "/prompt" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        lastPrompt = JSON.parse(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ prompt_id: "mock-1" }));
      });
      return;
    }
    if (req.url === "/history/mock-1") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        "mock-1": {
          status: { status_str: "success", completed: true, messages: [] },
          outputs: { "92": { images: [{ filename: "H3_http_00001_.mp4", subfolder: "video", type: "output" }] } },
        },
      }));
      return;
    }
    if (req.url?.startsWith("/view?")) {
      res.writeHead(200, { "content-type": "video/mp4" });
      res.end(Buffer.from("fake-mp4-bytes"));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port;
  process.env.BROS_H3_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.BROS_H3_API_KEY = "test-key-123";

  const ws = mkdtempSync(join(tmpdir(), "brosai-video-ws-"));
  const { startVideoJob, listVideoJobs, h3HttpConfigured, h3ServerStatus } = await import("../src/video.ts");

  assert.equal(h3HttpConfigured(), true);
  assert.equal((await h3ServerStatus()).running, true);

  const job = await startVideoJob("a red kite over a meadow", { cwd: ws });
  // Wait for completion (poll loop is 30s; mock completes on first poll after one sleep).
  const deadline = Date.now() + 90_000;
  let final: any = null;
  while (Date.now() < deadline) {
    final = listVideoJobs().find((j) => j.id === job.id);
    if (final && ["done", "error"].includes(final.status)) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  assert.equal(final?.status, "done", `job ended as ${final?.status}: ${final?.error ?? ""}`);
  assert.ok(existsSync(join(ws, final.file!)), "MP4 saved into workspace");
  assert.equal(lastAuth, "Bearer test-key-123");
  assert.match(lastPrompt.prompt["131"].inputs.prompt, /red kite/);
  assert.equal(lastPrompt.prompt["127"].inputs.unet_name, "minimax_h3_fl2va_pruned_w6a8.safetensors");

  server.close();
  delete process.env.BROS_H3_BASE_URL;
  delete process.env.BROS_H3_API_KEY;
});
