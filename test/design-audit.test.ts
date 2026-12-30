import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { runDesignAudit } = await import("../src/tools/design-audit.ts");

const temp = mkdtempSync(join(tmpdir(), "brosai-design-audit-"));

try {
  // A broken page: overflow, overlapping siblings, broken image, clipped text, JS error.
  writeFileSync(
    join(temp, "index.html"),
    `<!doctype html><html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0">
      <section style="width:400px;height:200px">
        <div style="position:absolute;left:0;top:0;width:300px;height:120px;background:#ccc"></div>
        <div style="position:absolute;left:50px;top:50px;width:300px;height:120px;background:#999"></div>
      </section>
      <!-- positioned wrapper whose box spans its children: nesting, not a collision -->
      <section style="position:relative;width:400px;height:200px">
        <div style="width:300px;height:120px;background:#ccc"></div>
        <div style="width:300px;height:120px;background:#999"></div>
      </section>
      <p style="width:150px;height:24px;overflow:hidden;white-space:nowrap">A very long line of text that is wider than its box</p>
      <img src="missing.png">
      <div style="width:2000px;height:20px"></div>
      <script>throw new Error("boom-test")</script>
    </body></html>`,
    "utf8",
  );

  const bad = await runDesignAudit({ dir: temp });

  if (bad.note && /No local Chrome|No local Chromium/i.test(bad.note)) {
    // No browser on this machine: the auditor must degrade cleanly, not throw.
    console.log("design-audit: skipped (no local browser)");
    assert.equal(bad.browser, "none");
    assert.deepEqual(bad.issues, []);
  } else {
    assert.equal(bad.ok, false, "broken page should report issues");
    const types = new Set(bad.issues.map((i) => i.type));
    for (const want of ["horizontal-overflow", "overlap", "broken-image", "clipped-text", "console-error"]) {
      assert.ok(types.has(want as any), `expected a ${want} issue, got: ${[...types].join(", ")}`);
    }
    // Every viewport is audited and every issue is tagged with one.
    const viewports = new Set(bad.issues.map((i) => i.viewport));
    assert.ok(viewports.has("desktop (1440x900)"));
    assert.ok(viewports.has("mobile (390x844)"));
    assert.ok(bad.issues.every((i) => typeof i.selector === "string" && typeof i.detail === "string"));
    // Console errors are collected per viewport, not duplicated across passes.
    const consoleErrs = bad.issues.filter((i) => i.type === "console-error");
    assert.equal(consoleErrs.length, 2, `expected 2 console-error issues, got ${consoleErrs.length}`);

    // A clean page reports no issues at all.
    writeFileSync(
      join(temp, "clean.html"),
      `<!doctype html><html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0">
        <h1>Hello</h1><p>Short text.</p>
      </body></html>`,
      "utf8",
    );
    const clean = await runDesignAudit({ dir: temp, entry: "clean.html" });
    assert.equal(clean.ok, true, `clean page should pass, got: ${JSON.stringify(clean.issues)}`);
    assert.equal(clean.issues.length, 0);

    // Unknown entry yields a clean 404-style pass (no crash, no browser leak).
    const missing = await runDesignAudit({ dir: temp, entry: "does-not-exist.html" });
    assert.equal(missing.ok, true);
    assert.equal(missing.issues.length, 0);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
