import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const { panel, kvCard, wrapText, visibleWidth, rule } = await import(pathToFileURL(join(SRC, "tui.ts")).href);

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("panel draws borders and pads rows to equal width", () => {
  const out = strip(panel(["hello", "longer line here"], { title: "T" }));
  const rows = out.split("\n");
  assert.equal(rows.length, 4);
  assert.ok(rows[0].startsWith("┌") && rows[0].endsWith("┐"), rows[0]);
  assert.ok(rows[3].startsWith("└") && rows[3].endsWith("┘"), rows[3]);
  assert.ok(rows[0].includes("T"), "title on top border");
  for (const r of rows) assert.equal(r.length, rows[0].length, `row widths differ: ${JSON.stringify(r)}`);
});

test("panel wraps long lines instead of overflowing", () => {
  const out = strip(panel(["word ".repeat(40).trim()], { width: 20 }));
  const rows = out.split("\n");
  for (const r of rows) assert.ok(r.length <= 24, `row too wide: ${r.length}`);
});

test("kvCard aligns keys and carries the title", () => {
  const out = strip(kvCard("status", [["a", "1"], ["longer", "2"]]));
  assert.ok(out.includes("status"));
  const body = out.split("\n").slice(1, -1);
  assert.equal(body[0].indexOf("1"), body[1].indexOf("2"), "values should start in the same column");
});

test("wrapText splits on word boundaries", () => {
  const lines = wrapText("one two three four", 7);
  assert.deepEqual(lines, ["one two", "three", "four"]);
});

test("visibleWidth ignores ANSI escapes", () => {
  assert.equal(visibleWidth("\x1b[31mabc\x1b[0m"), 3);
});

test("rule renders a divider, with and without label", () => {
  assert.equal(strip(rule(undefined, 10)), "─".repeat(10));
  assert.ok(strip(rule("hi", 10)).includes("hi"));
});
