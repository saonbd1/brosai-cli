// Verifies usage totals survive session saves while older session files remain readable.
// Run: bun test/session-usage.test.ts
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSession, saveSession } from "../src/session.ts";

const dir = mkdtempSync(join(tmpdir(), "brosai-session-usage-"));
const previousDir = process.env.BROS_DIR;
process.env.BROS_DIR = dir;

try {
  const file = saveSession({
    provider: "test",
    model: "test-model",
    cwd: dir,
    history: [],
    usage: { input: 120, output: 45 },
    costUsd: 0.07,
    steps: 3,
  });
  const saved = loadSession(file);
  assert.deepEqual(saved?.usage, { input: 120, output: 45 });
  assert.equal(saved?.costUsd, 0.07);
  assert.equal(saved?.steps, 3);

  const legacyFile = saveSession({ provider: "test", model: "test-model", cwd: dir, history: [] });
  const legacy = loadSession(legacyFile);
  assert.equal(legacy?.usage, undefined);
  assert.equal(legacy?.costUsd, undefined);
  assert.equal(legacy?.steps, undefined);
  console.log("Session usage persistence checks passed.");
} finally {
  if (previousDir === undefined) delete process.env.BROS_DIR;
  else process.env.BROS_DIR = previousDir;
  rmSync(dir, { recursive: true, force: true });
}
