#!/usr/bin/env node
// Smoke-check the embedded/generated TS modules: they must parse and export
// non-empty strings. Widget JS is additionally syntax-checked because it runs
// in the browser, not in Node.
// Usage: node tools/check-embeds.mjs   (exit 1 on any failure)

const mods = [
  ["dashboard", "../src/dashboard.ts", "DASHBOARD_HTML"],
  ["public", "../src/public.ts", "PUBLIC_HTML"],
  ["legal/privacy", "../src/legal.ts", "PRIVACY_HTML"],
  ["legal/terms", "../src/legal.ts", "TERMS_HTML"],
  ["widget", "../src/widget.ts", "WIDGET_JS"],
];

let fail = 0;
for (const [name, path, exp] of mods) {
  try {
    const m = await import(path);
    const v = m[exp];
    if (typeof v !== "string" || v.length < 100) {
      console.error(`FAIL ${name}: ${exp} missing or too small (${typeof v}, ${v?.length ?? 0})`);
      fail = 1;
      continue;
    }
    if (name === "widget") {
      new Function(v); // throws on syntax error in the embedded browser JS
    }
    console.log(`ok   ${name} (${v.length} bytes)`);
  } catch (e) {
    console.error(`FAIL ${name}: ${e.message}`);
    fail = 1;
  }
}
process.exit(fail);
