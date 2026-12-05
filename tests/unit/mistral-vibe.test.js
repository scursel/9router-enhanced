import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, writeFile, rm, readFile, access } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { MistralVibeExecutor } from "../../open-sse/executors/mistral-vibe.js";

const options = { model: "default", body: { messages: [{ role: "user", content: "hello" }] }, credentials: { apiKey: "fixture" } };
const executor = new MistralVibeExecutor();
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("rejects Studio keys before starting a session", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ plan_type: "API" }));
  expect((await executor.execute(options)).response.status).toBe(403);
});

it("rejects client tool requests before authentication", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const { response } = await executor.execute({ ...options, body: { ...options.body, tools: [{}] } });
  expect(response.status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
});

it("terminates ACP and removes its private home when the reader cancels", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vibe-fixture-"));
  const binary = path.join(dir, "fixture");
  const marker = path.join(dir, "marker");
  await writeFile(binary, `#!${process.execPath}
const fs = require("node:fs");
const send = o => console.log(JSON.stringify(o));
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, params } = JSON.parse(line);
  if (id === 4) return send({ id, result: { configOptions: [{ id: "model", currentValue: params.value }] } });
  if (id === 3) {
    if (process.platform !== "win32") require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: ["ignore", "inherit", "ignore"] });
    fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify([process.pid, process.env.HOME]));
    fs.mkdirSync(process.env.HOME + "/readonly", { mode: 0o500 });
    send({ method: "session/update", params: {sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } } } });
  } else send({ id, result: { sessionId: "s" } });
});
`, { mode: 0o700 });
  try {
    vi.stubEnv("VIBE_ACP_BIN", binary);
    vi.stubGlobal("fetch", async () => Response.json({ plan_type: "CHAT" }));
    const { response } = await executor.execute({ ...options, model: "deepseek-v4-1-flash-1017", stream: true });
    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("hello");
    await reader.cancel();
    const [pid, home] = JSON.parse(await readFile(marker, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
    await expect(access(home)).rejects.toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it.each([{ strictProxy: true }, { proxyPoolId: "pool" }, { vercelRelayUrl: "https://relay.invalid" }, { connectionProxyEnabled: true }])("refuses proxy configuration before authentication", async proxyOptions => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect((await executor.execute({ ...options, proxyOptions })).response.status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
});

it("preserves client cancellation during plan verification", async () => {
  const controller = new AbortController();
  vi.stubGlobal("fetch", async () => { controller.abort(); controller.signal.throwIfAborted(); });
  await expect(executor.execute({ ...options, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
});

it.skipIf(process.platform === "win32")("aborts a pending first chunk even when a descendant holds stdout open", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vibe-abort-"));
  const binary = path.join(dir, "fixture");
  const marker = path.join(dir, "ready");
  const controller = new AbortController();
  try {
    await writeFile(binary, `#!${process.execPath}
require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: ["ignore", "inherit", "ignore"] });
require("node:fs").writeFileSync(${JSON.stringify(marker)}, process.env.HOME);
process.stdin.resume();
`, { mode: 0o700 });
    vi.stubEnv("VIBE_ACP_BIN", binary);
    vi.stubGlobal("fetch", async () => Response.json({ plan_type: "CHAT" }));
    const pending = executor.execute({ ...options, signal: controller.signal });
    await vi.waitFor(() => access(marker));
    const home = await readFile(marker, "utf8");
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await expect(access(home)).rejects.toThrow();
  } finally {
    controller.abort();
    await rm(dir, { recursive: true, force: true });
  }
});
