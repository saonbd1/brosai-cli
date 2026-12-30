import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as nodeModule from "node:module";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

// stripTypeScriptTypes exists on Node >=22.13 but not in Bun's node:module
// shim; Bun.Transpiler covers `bun test`. Pick whichever runtime we are on.
const stripTypes = (typeof Bun !== "undefined"
  ? (m: string) => new Bun.Transpiler({ loader: "ts" }).transformSync(m)
  : (m: string) => (nodeModule as Record<string, (s: string) => string>).stripTypeScriptTypes(m));

test("readConfig refuses a corrupt file, keeps a backup, and recordUsage never overwrites it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bros-cfg-"));
  process.env.BROS_DIR = dir;
  const cfgMod = await import(pathToFileURL(join(SRC, "config.ts")).href);
  cfgMod.writeConfig({ version: 1, providers: { openai: { settings: { apiKey: "sk-test" }, updatedAt: "" } } });
  const p = cfgMod.configPath();
  writeFileSync(p, readFileSync(p, "utf8") + ",");
  assert.throws(() => cfgMod.readConfig(), cfgMod.ConfigCorruptError);
  cfgMod.recordUsage(1, 1, 0);
  assert.ok(readFileSync(p, "utf8").includes("sk-test"), "key must survive");
  assert.ok(existsSync(p + ".corrupt"));
});

test("missing config is still an empty config", async () => {
  process.env.BROS_DIR = mkdtempSync(join(tmpdir(), "bros-none-"));
  const { readConfig } = await import(pathToFileURL(join(SRC, "config.ts")).href);
  assert.deepEqual(readConfig().providers, {});
});

test("every provider/model switch path re-syncs the context window", () => {
  const src = readFileSync(`${SRC}/cli.ts`, "utf8");
  // telegram, main, repl provider, repl model x2, web setProvider, web configure
  assert.ok((src.match(/syncContextWindow\(opts,/g) ?? []).length >= 7);
  const tg = src.slice(src.indexOf("async function telegramCmd"), src.indexOf("let activeRepl"));
  assert.match(tg, /syncContextWindow\(opts, provider\)/, "telegram mode must set the window before starting the bot");
});

test("guessContextWindow maps models to their documented windows", () => {
  const src = readFileSync(`${SRC}/modelctx.ts`, "utf8");
  const m = /export function guessContextWindow[\s\S]*?\n}\n/.exec(src)![0];
  const js = stripTypes(m.replace(/^export /, ""));
  const g = new Function(`${js}; return guessContextWindow;`)();
  assert.equal(g("anthropic", "claude-sonnet-4-5"), 200000);
  assert.equal(g("openai", "gpt-5"), 400000);
  assert.equal(g("openai", "gpt-4.1"), 1_000_000);
  assert.equal(g("openai", "gpt-4o"), 128000);
  assert.equal(g("deepseek", "deepseek-chat"), 128000);
  assert.equal(g("ollama", "qwen3:8b"), 262144);
  assert.equal(g("groq", "llama-3.3-70b-versatile"), 131072);
  assert.equal(g("cerebras", "gpt-oss-120b"), 131072);
  assert.equal(g("ollama", "totally-unknown-model"), 128000);
});
