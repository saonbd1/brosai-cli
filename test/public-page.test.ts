// Guards the public chat page (brosai public / chat.saonbd.bond):
// - src/public.ts must be regenerated from src/public.html (node tools/embed-public.mjs)
// - the Send button must not pass its click event to send() as the message text
// Run: node test/public-page.test.ts
import { readFileSync } from "node:fs";
import { PUBLIC_HTML } from "../src/public.ts";

const html = readFileSync(new URL("../src/public.html", import.meta.url), "utf8");
let fail = 0;
const ok = (name: string, cond: boolean) => { console.log((cond ? "ok  " : "FAIL") + " " + name); if (!cond) fail++; };

ok("public.ts is in sync with public.html (run: node tools/embed-public.mjs)", PUBLIC_HTML === html);
ok("Send button does not bind send() directly (MouseEvent would become the text)", !/\.onclick\s*=\s*send\s*;/.test(html));

// Run the real send() text-extraction against a click event and a forced string.
const m = /async function send\(forced\) \{\n\s*(const text = [^\n]+)/.exec(html);
ok("send() text extraction found", !!m);
if (m) {
  const extract = new Function("forced", "$", m[1] + "; return text;");
  const $ = () => ({ value: "  hello  " });
  let clickText: unknown;
  try { clickText = extract({ type: "click" }, $); } catch { clickText = "THREW"; }
  ok("click event -> uses the input box text", clickText === "hello");
  ok("forced string (pending message) is sent as-is", extract(" queued ", $) === "queued");
  ok("no argument (Enter key) -> input box text", extract(undefined, $) === "hello");
}
console.log(fail ? `\n${fail} FAILED` : "\nAll public page checks passed.");
process.exit(fail ? 1 : 0);
