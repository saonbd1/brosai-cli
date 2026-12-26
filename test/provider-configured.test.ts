// Verifies provider readiness can be exposed as a boolean without returning credentials.
// Run: bun test/provider-configured.test.ts
import { strict as assert } from "node:assert";
import { isProviderConfigured, safeProviderBaseUrl } from "../src/secrets.ts";

const oldKey = process.env.OPENAI_API_KEY;
const oldGeneric = process.env.BROSAI_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.BROSAI_API_KEY;

try {
  assert.equal(isProviderConfigured("ollama"), true);
  assert.equal(isProviderConfigured("openai"), false);
  assert.equal(isProviderConfigured("custom", { apiKey: "test-secret" }), true);
  assert.equal(isProviderConfigured("custom", { apiKey: "  " }), false);
  process.env.OPENAI_API_KEY = "test-secret";
  assert.equal(isProviderConfigured("openai"), true);
  assert.equal(isProviderConfigured("unknown"), false);
  assert.equal(safeProviderBaseUrl("https://api.example.com/v1"), "https://api.example.com/v1");
  assert.equal(safeProviderBaseUrl("https://user:secret@example.com/v1"), undefined);
  assert.equal(safeProviderBaseUrl("https://api.example.com/v1?api_key=test-secret"), undefined);
  console.log("Provider configuration status checks passed.");
} finally {
  if (oldKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = oldKey;
  if (oldGeneric === undefined) delete process.env.BROSAI_API_KEY;
  else process.env.BROSAI_API_KEY = oldGeneric;
}
