import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeZip } from "./office-zip-fixture.ts";

const docx = makeZip({
  "word/document.xml": `<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Preview guide</w:t></w:r></w:p><w:p><w:r><w:t>Safe &amp; readable</w:t></w:r></w:p></w:body></w:document>`,
});
const pptx = makeZip({
  "ppt/slides/slide1.xml": `<p:sld><p:sp><a:p><a:r><a:t>Opening slide</a:t></a:r></a:p></p:sp><p:sp><a:p><a:r><a:t>Welcome</a:t></a:r></a:p></p:sp></p:sld>`,
  "ppt/slides/slide2.xml": `<p:sld><p:sp><a:p><a:r><a:t>Second slide</a:t></a:r></a:p></p:sp></p:sld>`,
});
const { OfficePreviewError, renderOfficePreview } = await import("../src/office-preview.ts");
const wordHtml = renderOfficePreview("guide.docx", docx);
assert.match(wordHtml, /<h1>Preview guide<\/h1>/);
assert.match(wordHtml, /Safe &amp; readable/);
const slidesHtml = renderOfficePreview("slides.pptx", pptx);
assert.match(slidesHtml, /Opening slide/);
assert.match(slidesHtml, /Second slide/);
assert.throws(() => renderOfficePreview("broken.docx", Buffer.from("broken")), OfficePreviewError);
assert.throws(() => renderOfficePreview("guide.docx", Buffer.alloc(25 * 1024 * 1024 + 1)), OfficePreviewError);
const corruptedDocx = Buffer.from(docx);
const corruptIndex = corruptedDocx.indexOf(Buffer.from("Preview guide"));
assert.ok(corruptIndex >= 0);
corruptedDocx[corruptIndex] = corruptedDocx[corruptIndex]! ^ 1;
assert.throws(() => renderOfficePreview("guide.docx", corruptedDocx), /integrity check/);

const temp = mkdtempSync(join(tmpdir(), "brosai-office-preview-"));
writeFileSync(join(temp, "guide.docx"), docx);
const { startWebServer } = await import("../src/web.ts");
const bridge = startWebServer({
  port: 0,
  approvals: [],
  onMessage: async () => ({ reply: "ok" }),
  control: { getState: () => ({ cwd: temp }) } as any,
});
try {
  await new Promise<void>((resolve, reject) => {
    bridge.server.once("listening", resolve);
    bridge.server.once("error", reject);
  });
  const address = bridge.server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const preview = await fetch(`${base}/api/office-preview?path=guide.docx`);
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /Preview guide/);
  const traversal = await fetch(`${base}/api/office-preview?path=..%2Foutside.docx`);
  assert.equal(traversal.status, 404);
} finally {
  await new Promise<void>((resolve, reject) => bridge.server.close((error) => error ? reject(error) : resolve()));
  rmSync(temp, { recursive: true, force: true });
}
