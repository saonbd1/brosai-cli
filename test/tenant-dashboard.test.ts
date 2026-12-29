import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeZip } from "./office-zip-fixture.ts";

const temp = mkdtempSync(join(tmpdir(), "brosai-tenant-dashboard-"));
const envNames = ["BROS_DIR", "BROS_PUBLIC_URL", "BROS_PUBLIC_DAILY", "BROS_PUBLIC_HOURLY", "BROS_TENANT_DAILY", "BROS_TENANT_HOURLY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "USERPROFILE", "HOME"] as const;
const previousEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
process.env.BROS_DIR = join(temp, "accounts");
process.env.BROS_PUBLIC_URL = "https://chat.example.test";
process.env.BROS_PUBLIC_DAILY = "100";
process.env.BROS_PUBLIC_HOURLY = "30";
process.env.BROS_TENANT_DAILY = "100";
process.env.BROS_TENANT_HOURLY = "30";
delete process.env.DEEPSEEK_API_KEY;
process.env.OPENAI_API_KEY = "test-openai-key";
process.env.USERPROFILE = join(temp, "home");
process.env.HOME = join(temp, "home");

try {
  const [{ createUser, getOrCreateGoogleUser, makeSessionToken, consumeQuota, setByok, encryptSecret }, { startTenantServer }, { sanitizeUserId }, { saveSession }] = await Promise.all([
    import("../src/accounts.ts"),
    import("../src/tenantweb.ts"),
    import("../src/memory.ts"),
    import("../src/session.ts"),
  ]);
  const first = createUser("alice", "password-123");
  const second = createUser("bobby", "password-456");
  const google = getOrCreateGoogleUser("google-subject", "google@example.test");
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (!first.ok || !second.ok) throw new Error("failed to create fixture users");
  assert.deepEqual(consumeQuota(google), { allowed: true, remainingToday: 99, remainingHour: 29 });

  const root = join(temp, "home", ".brosai-tenants");
  const aliceWorkspace = join(root, sanitizeUserId(first.user.id), "workspace");
  const bobbyWorkspace = join(root, sanitizeUserId(second.user.id), "workspace");
  mkdirSync(aliceWorkspace, { recursive: true });
  mkdirSync(bobbyWorkspace, { recursive: true });
  writeFileSync(join(aliceWorkspace, "guide.docx"), makeZip({
    "word/document.xml": `<w:document><w:body><w:p><w:r><w:t>Alice document</w:t></w:r></w:p></w:body></w:document>`,
  }));
  writeFileSync(join(bobbyWorkspace, "private.docx"), makeZip({
    "word/document.xml": `<w:document><w:body><w:p><w:r><w:t>Bobby private document</w:t></w:r></w:p></w:body></w:document>`,
  }));
  for (const [user, title] of [[first.user, "Alice private chat"], [second.user, "Bobby private chat"]] as const) {
    saveSession({
      provider: "test-provider",
      model: "test-model",
      cwd: join(root, sanitizeUserId(user.id), "workspace"),
      history: [{ role: "user", content: title }],
    }, join(root, sanitizeUserId(user.id)));
  }

  const server = startTenantServer(0);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const cookie = `pb_session=${encodeURIComponent(makeSessionToken(first.user))}`;
    const page = await fetch(base, { headers: { cookie } });
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /data-home-dashboard="true"/);

    const state = await fetch(`${base}/api/state`, { headers: { cookie } }).then((r) => r.json());
    assert.deepEqual(state.user, { name: "alice", email: null });
    assert.equal(state.quota.remainingToday, 100);
    assert.equal(state.quota.remainingHour, 30);

    const sessions = await fetch(`${base}/api/sessions`, { headers: { cookie } }).then((r) => r.json());
    assert.equal(sessions.sessions.length, 1);
    assert.equal(sessions.sessions[0].title, "Alice private chat");

    const officePreview = await fetch(`${base}/api/office-preview?path=guide.docx`, { headers: { cookie } });
    assert.equal(officePreview.status, 200);
    assert.match(await officePreview.text(), /Alice document/);
    const otherTenantPath = encodeURIComponent(`../../${sanitizeUserId(second.user.id)}/workspace/private.docx`);
    const otherTenantPreview = await fetch(`${base}/api/office-preview?path=${otherTenantPath}`, { headers: { cookie } });
    assert.equal(otherTenantPreview.status, 404, "Office previews must stay inside the signed-in user's workspace");

    const googleCookie = `pb_session=${encodeURIComponent(makeSessionToken(google))}`;
    const googleState = await fetch(`${base}/api/state`, { headers: { cookie: googleCookie } }).then((r) => r.json());
    assert.deepEqual(googleState.user, { name: "google@example.test", email: "google@example.test" });
    assert.equal(googleState.quota.remainingToday, 99);
    assert.equal(googleState.quota.remainingHour, 29);

    const charlie = createUser("charlie", "password-789");
    assert.equal(charlie.ok, true);
    if (!charlie.ok) throw new Error("failed to create provider preference fixture");
    const savedFile = saveSession({
      provider: "colab-gptoss",
      model: "ggml-org/gpt-oss-20b-GGUF",
      cwd: join(root, sanitizeUserId(charlie.user.id), "workspace"),
      history: [{ role: "user", content: "Older gpt-oss chat" }],
    }, join(root, sanitizeUserId(charlie.user.id)));
    const charlieCookie = `pb_session=${encodeURIComponent(makeSessionToken(charlie.user))}`;
    const chooseOpenai = await fetch(`${base}/api/provider`, {
      method: "POST", headers: { cookie: charlieCookie, "content-type": "application/json" },
      body: JSON.stringify({ id: "openai" }),
    }).then((r) => r.json());
    assert.equal(chooseOpenai.ok, true);
    let charlieState = await fetch(`${base}/api/state`, { headers: { cookie: charlieCookie } }).then((r) => r.json());
    assert.equal(charlieState.provider.id, "openai");
    assert.equal(charlieState.provider.model, "gpt-5", "switching providers must not carry an older session's model");
    assert.equal(charlieState.providers.find((p: { id: string }) => p.id === "openai").active, true);
    const loadOldSession = await fetch(`${base}/api/session`, {
      method: "POST", headers: { cookie: charlieCookie, "content-type": "application/json" },
      body: JSON.stringify({ action: "load", file: savedFile }),
    }).then((r) => r.json());
    assert.equal(loadOldSession.ok, true);
    charlieState = await fetch(`${base}/api/state`, { headers: { cookie: charlieCookie } }).then((r) => r.json());
    assert.equal(charlieState.provider.id, "openai", "loading an older session must not replace the selected provider");

    const erin = createUser("erin", "password-789");
    assert.equal(erin.ok, true);
    if (!erin.ok) throw new Error("failed to create persisted provider fixture");
    const erinDir = join(root, sanitizeUserId(erin.user.id));
    saveSession({
      provider: "colab-gptoss",
      model: "ggml-org/gpt-oss-20b-GGUF",
      cwd: join(erinDir, "workspace"),
      history: [{ role: "user", content: "Previous gpt-oss chat" }],
    }, erinDir);
    writeFileSync(join(erinDir, "config.json"), JSON.stringify({ providerId: "openai" }) + "\n");
    const erinCookie = `pb_session=${encodeURIComponent(makeSessionToken(erin.user))}`;
    const erinState = await fetch(`${base}/api/state`, { headers: { cookie: erinCookie } }).then((r) => r.json());
    assert.equal(erinState.provider.id, "openai");
    assert.equal(erinState.provider.model, "gpt-5", "server restart must honor the saved provider over an older session");

    const dana = createUser("dana", "password-789");
    assert.equal(dana.ok, true);
    if (!dana.ok) throw new Error("failed to create BYOK provider fixture");
    assert.equal(setByok(dana.user, {
      provider: "openrouter",
      apiKeyEnc: encryptSecret("test-openrouter-key"),
      model: "openai/gpt-5",
      baseUrl: "https://openrouter.ai/api/v1",
    }), true);
    const danaCookie = `pb_session=${encodeURIComponent(makeSessionToken(dana.user))}`;
    const danaInitialState = await fetch(`${base}/api/state`, { headers: { cookie: danaCookie } }).then((r) => r.json());
    assert.equal(danaInitialState.provider.id, "openrouter");
    const danaSwitch = await fetch(`${base}/api/provider`, {
      method: "POST", headers: { cookie: danaCookie, "content-type": "application/json" },
      body: JSON.stringify({ id: "openai" }),
    }).then((r) => r.json());
    assert.equal(danaSwitch.ok, true);
    const danaState = await fetch(`${base}/api/state`, { headers: { cookie: danaCookie } }).then((r) => r.json());
    assert.equal(danaState.provider.id, "openai", "a different selection must take precedence over the saved BYOK provider");
    assert.equal(danaState.providers.find((p: { id: string }) => p.id === "openai").active, true);

    const eve = createUser("eve", "password-789");
    assert.equal(eve.ok, true);
    if (!eve.ok) throw new Error("failed to create provider key fixture");
    const eveCookie = `pb_session=${encodeURIComponent(makeSessionToken(eve.user))}`;
    const beforeKey = await fetch(`${base}/api/state`, { headers: { cookie: eveCookie } }).then((r) => r.json());
    assert.equal(beforeKey.providers.find((p: { id: string }) => p.id === "deepseek").configured, false);
    const saveKey = await fetch(`${base}/api/provider/configure`, {
      method: "POST", headers: { cookie: eveCookie, "content-type": "application/json" },
      body: JSON.stringify({
        id: "deepseek",
        model: "deepseek-chat",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "test-deepseek-key",
      }),
    }).then((r) => r.json());
    assert.equal(saveKey.ok, true);
    const afterKey = await fetch(`${base}/api/state`, { headers: { cookie: eveCookie } }).then((r) => r.json());
    assert.equal(afterKey.provider.id, "deepseek");
    assert.equal(afterKey.providers.find((p: { id: string }) => p.id === "deepseek").active, true);
    assert.equal(afterKey.providers.find((p: { id: string }) => p.id === "deepseek").configured, true);
    const accountStore = readFileSync(join(temp, "accounts", "accounts.json"), "utf8");
    assert.equal(accountStore.includes("test-deepseek-key"), false, "BYOK key must not be written in plaintext");
    assert.match(JSON.parse(accountStore).users.eve.byok.apiKeyEnc, /^v1\./);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
} finally {
  for (const name of envNames) {
    const value = previousEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(temp, { recursive: true, force: true });
}
