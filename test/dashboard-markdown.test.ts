import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const html = readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
const start = html.indexOf("    function md(src){");
const end = html.indexOf("\n    function addAssistantText(){", start);
assert.ok(start >= 0 && end > start, "dashboard markdown renderer is present");
const definition = html.slice(start, end).trim();
const escapeHtml = (value: unknown) => String(value).replace(/[&<>"']/g, (ch) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[ch]!));
const md = new Function("esc", "window", `${definition}; return md;`)(escapeHtml, { _cwd: "" }) as (source: string) => string;

test("renders markdown tables and separator alignment as semantic HTML", () => {
  const rendered = md([
    "| Name | Count | Notes |",
    "| :--- | ---: | :---: |",
    "| **Alpha** | 3 | `ready` |",
    "| Beta | 12 | done |",
    "| **Pipe|inside** | 4 | aligned |",
  ].join("\n"));

  assert.match(rendered, /<table class="md-table">/);
  assert.match(rendered, /<th style="text-align:left">Name<\/th>/);
  assert.match(rendered, /<th style="text-align:right">Count<\/th>/);
  assert.match(rendered, /<th style="text-align:center">Notes<\/th>/);
  assert.match(rendered, /<strong>Alpha<\/strong>/);
  assert.match(rendered, /<strong>Pipe\|inside<\/strong>/);
  assert.match(rendered, /<code class="ic">ready<\/code>/);
  assert.doesNotMatch(rendered, /---/);
});

test("escapes table cell HTML and keeps escaped pipes inside their cell", () => {
  const rendered = md([
    "| Value | Detail |",
    "| --- | --- |",
    "| <img src=x onerror=alert(1)> | left\\|right |",
  ].join("\n"));

  assert.match(rendered, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(rendered, /left&#124;right/);
  assert.doesNotMatch(rendered, /<img src=x/);
  assert.equal((rendered.match(/<td /g) ?? []).length, 2);
});

test("leaves pipe examples inside fenced code blocks untouched", () => {
  const rendered = md("```md\n| Name | Count |\n| --- | --- |\n```");

  assert.match(rendered, /<pre class="code">\| Name \| Count \|<br>\| --- \| --- \|<\/pre>/);
  assert.doesNotMatch(rendered, /<table class="md-table">/);
});

test("previews local Office links in chat while keeping downloads available", () => {
  const rendered = md("[Project notes](docs/project.docx)\n\n[Pitch deck](slides/pitch.pptx)");

  assert.match(rendered, /class="chat-office"/);
  assert.match(rendered, /\/api\/office-preview\?path=docs%2Fproject\.docx/);
  assert.match(rendered, /\/api\/office-preview\?path=slides%2Fpitch\.pptx/);
  assert.match(rendered, /\/api\/file\?path=docs%2Fproject\.docx&amp;download=1/);
  assert.match(rendered, /Word/);
  assert.match(rendered, /PowerPoint/);
});

test("all embedded dashboard scripts parse", () => {
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length > 0, "dashboard includes an inline script");
  for (const script of scripts) new Function(script[1]);
});
