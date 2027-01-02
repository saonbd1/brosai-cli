// Skill selection ("active skills") tests: per-workspace selection store,
// prompt index filtering, and load_skill gating. Hermetic via a temp BROS_DIR.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  saveSkill, listSkills, getSelectedSkills, setSelectedSkills, resolveActiveSkills,
} from "../src/skills.ts";
import { loadContextFiles } from "../src/prompt.ts";
import { SESSION_TOOLS } from "../src/tools/session-tools.ts";

const HOME = mkdtempSync(join(tmpdir(), "brosai-skillselect-home-"));
process.env.BROS_DIR = HOME;
process.env.BROS_CONFIG_PATH = join(HOME, "config.json");

const wsA = mkdtempSync(join(tmpdir(), "brosai-skillselect-wsa-"));
const wsB = mkdtempSync(join(tmpdir(), "brosai-skillselect-wsb-"));

const loadSkill = () => SESSION_TOOLS.find((t) => t.name === "load_skill")!;
const ctxOf = (cwd: string) => ({ cwd, noGlobalSkills: false }) as any;

test("selection store: sanitize, dedupe, per-workspace isolation, clear", () => {
  assert.deepEqual(getSelectedSkills(wsA), []);
  const set = setSelectedSkills(wsA, ["Commit Style", "commit-style", "code-review"]);
  assert.deepEqual(set, ["commit-style", "code-review"]);
  assert.deepEqual(getSelectedSkills(wsA), ["commit-style", "code-review"]);
  // other workspace untouched; clearing one leaves the other alone
  setSelectedSkills(wsB, ["deploy"]);
  assert.deepEqual(getSelectedSkills(wsB), ["deploy"]);
  setSelectedSkills(wsB, []);
  assert.deepEqual(getSelectedSkills(wsB), []);
  assert.deepEqual(getSelectedSkills(wsA), ["commit-style", "code-review"]);
});

test("resolveActiveSkills filters to selection and prunes uninstalled names", () => {
  saveSkill(wsA, "alpha", "---\nname: alpha\ndescription: A skill\n---\nbody");
  saveSkill(wsA, "beta", "---\nname: beta\ndescription: B skill\n---\nbody");
  assert.equal(listSkills(wsA).length, 2);
  // no selection → everything
  setSelectedSkills(wsA, []);
  assert.deepEqual(resolveActiveSkills(wsA).map((s) => s.name), ["alpha", "beta"]);
  // selection filters (selection order kept by the store, list is name-sorted)
  setSelectedSkills(wsA, ["beta", "ghost-skill"]);
  assert.deepEqual(resolveActiveSkills(wsA).map((s) => s.name), ["beta"]);
  // ghost pruned from the store
  assert.deepEqual(getSelectedSkills(wsA), ["beta"]);
  setSelectedSkills(wsA, []);
});

test("prompt index only lists selected skills while a selection is active", () => {
  setSelectedSkills(wsA, ["alpha"]);
  const withSel = loadContextFiles(wsA);
  assert.match(withSel, /### Available skills/);
  assert.match(withSel, /- alpha \(global\): A skill/);
  assert.doesNotMatch(withSel, /- beta /);
  // clearing the filter exposes everything again
  setSelectedSkills(wsA, []);
  assert.match(loadContextFiles(wsA), /- beta /);
});

test("load_skill tool: selected skill loads, unselected is refused with the active list", async () => {
  saveSkill(wsA, "gamma", "---\nname: gamma\ndescription: G skill\n---\ngamma body");
  setSelectedSkills(wsA, ["gamma"]);
  const ok = await loadSkill().execute({ name: "gamma" }, ctxOf(wsA));
  assert.equal(ok.ok, true);
  assert.match(String(ok.output), /gamma body/);
  const blocked = await loadSkill().execute({ name: "beta" }, ctxOf(wsA));
  assert.equal(blocked.ok, false);
  assert.match(String(blocked.output), /Skill not found: beta/);
  assert.match(String(blocked.output), /Available: gamma/);
  // no selection → every installed skill is activatable
  setSelectedSkills(wsA, []);
  const any = await loadSkill().execute({ name: "beta" }, ctxOf(wsA));
  assert.equal(any.ok, true);
});

test("global-scope skills participate in the same selection", () => {
  const info = saveSkill(wsA, "deploy", "deploys things", "project");
  assert.equal(info.scope, "project");
  // project-scope skill is selectable and, alone in the selection, the only active one
  setSelectedSkills(wsA, ["deploy"]);
  assert.deepEqual(resolveActiveSkills(wsA).map((s) => s.name), ["deploy"]);
  setSelectedSkills(wsA, []);
});

process.on("exit", () => {
  try { rmSync(HOME, { recursive: true, force: true }); } catch {}
  try { rmSync(wsA, { recursive: true, force: true }); } catch {}
  try { rmSync(wsB, { recursive: true, force: true }); } catch {}
});
