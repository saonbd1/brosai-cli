// Verifies approval-list SSE updates are pushed when approvals are added or resolved.
// Run: bun test/web-approvals.test.ts
import { startWebServer, type WebApproval } from "../src/web.ts";

let failures = 0;
const check = (name: string, ok: boolean, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
  if (!ok) failures++;
};

const approvals: WebApproval[] = [];
const bridge = startWebServer({
  port: 0,
  approvals,
  onMessage: async (text) => ({
    reply: text === "failure" ? "" : text,
    error: text === "failure" ? "test failure" : undefined,
    usage: { input: 12, output: 34, cost: 0.02 },
    turnUsage: { input: 4, output: 5, cost: 0.01, steps: 1, durationMs: 1234 },
  }),
  control: {
    getState: () => ({ mode: "act", provider: { id: "test", name: "Test", model: "test" }, providers: [], mcp: [] }),
    setMode: () => {},
    setProvider: async () => ({ ok: true }),
    addMcp: async () => ({ ok: true }),
    removeMcp: async () => ({ ok: true }),
    listCheckpoints: () => [{ hash: "abc", parent: null, label: "test checkpoint", time: "2026-01-01T00:00:00.000Z" }],
    getUsage: () => ({
      session: { input: 12, output: 34, costUsd: 0.02, steps: 2 },
      lifetime: { input: 56, output: 78, costUsd: 0.05 },
    }),
  },
});

await new Promise<void>((resolve) => bridge.server.once("listening", resolve));
const port = (bridge.server.address() as import("node:net").AddressInfo).port;
const usageResponse = await fetch(`http://127.0.0.1:${port}/api/usage`);
const usage = await usageResponse.json();
check("usage endpoint returns session and lifetime totals", usageResponse.ok && usage.session.input === 12 && usage.lifetime.costUsd === 0.05);
const checkpointsResponse = await fetch(`http://127.0.0.1:${port}/api/checkpoints`);
const checkpoints = await checkpointsResponse.json();
check("checkpoint endpoint returns workspace history", checkpointsResponse.ok && checkpoints.checkpoints[0].label === "test checkpoint");
const response = await fetch(`http://127.0.0.1:${port}/api/approvals/stream`);
const reader = response.body!.getReader();
const decoder = new TextDecoder();
let buffer = "";
const nextSnapshot = async () => {
  for (;;) {
    const frameEnd = buffer.indexOf("\n\n");
    if (frameEnd >= 0) {
      const frame = buffer.slice(0, frameEnd);
      buffer = buffer.slice(frameEnd + 2);
      const data = frame.match(/^data: (.*)$/m)?.[1];
      if (data !== undefined) return JSON.parse(data);
      continue;
    }
    const chunk = await reader.read();
    if (chunk.done) throw new Error("approval stream ended unexpectedly");
    buffer += decoder.decode(chunk.value, { stream: true });
  }
};

try {
  check("stream starts with current approvals", JSON.stringify(await nextSnapshot()) === "[]");

  let resolved: boolean | undefined;
  approvals.push({ id: 7, cmd: "npm test", resolve: (ok) => { resolved = ok; } });
  bridge.notifyApprovals?.();
  const pending = await nextSnapshot();
  check("new approval is pushed immediately", pending.length === 1 && pending[0].id === 7 && pending[0].cmd === "npm test");

  const approved = await fetch(`http://127.0.0.1:${port}/api/approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 7, ok: true, all: false }),
  });
  check("approval action is accepted", approved.ok);
  check("resolved approval is pushed as cleared", JSON.stringify(await nextSnapshot()) === "[]");
  check("approval promise receives the decision", resolved === true);

  const turnResponse = await fetch(`http://127.0.0.1:${port}/api/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "test", stream: true }),
  });
  const turnFrames = await turnResponse.text();
  const doneData = turnFrames.split("\n").find((line) => line.startsWith("data: ") && line.includes('"turnUsage"'))?.slice(6);
  const done = doneData ? JSON.parse(doneData) : {};
  check("stream completion includes per-turn usage and duration", turnResponse.ok && done.turnUsage?.steps === 1 && done.turnUsage?.durationMs === 1234);

  const failedTurnResponse = await fetch(`http://127.0.0.1:${port}/api/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "failure", stream: true }),
  });
  const failedFrames = await failedTurnResponse.text();
  const errorFrame = failedFrames.split("\n\n").find((frame) => frame.startsWith("event: error"));
  const errorData = errorFrame?.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
  const failedTurn = errorData ? JSON.parse(errorData) : {};
  check("stream errors include per-turn duration", failedTurnResponse.ok && failedTurn.error === "test failure" && failedTurn.turnUsage?.durationMs === 1234);
} finally {
  await reader.cancel();
  await new Promise<void>((resolve, reject) => {
    bridge.server.close((error) => error ? reject(error) : resolve());
  });
}

console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll web approval checks passed.");
process.exit(failures ? 1 : 0);
