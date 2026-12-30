// Syntax gate: parse every .ts file (src/, test/, root) with the same
// strip-types pipeline Node runs them with. `npm run check` only checked
// src/cli.ts before — a typo in any other file slipped through until runtime.
//
// Implementation: `node --check` on a file works only when Node classifies
// it as ESM (import-bearing or shebang'd); import-less files like pricing.ts
// fall back to CJS parsing and fail on `interface`. `--experimental-strip-types`
// via stdin also fails (stdin parses as plain JS). So we use
// module.stripTypeScriptTypes from node:module — exactly what Node's loader
// does — and report files whose types can't be stripped.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { stripTypeScriptTypes } from "node:module";

const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git" || entry === "dist") continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

const files = walk(root).sort();
let failed = 0;
for (const f of files) {
  try {
    stripTypeScriptTypes(readFileSync(f, "utf8"));
  } catch (e) {
    failed++;
    console.error(`✗ ${f.replace(root, ".")}: ${e instanceof Error ? e.message : e}`);
  }
}
if (failed) {
  console.error(`\n${failed} file(s) failed syntax check`);
  process.exit(1);
}
console.log(`syntax OK — ${files.length} files`);
