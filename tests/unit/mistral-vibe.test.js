import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, writeFile, rm, readFile, access } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { MistralVibeExecutor } from "../../open-sse/executors/mistral-vibe.js";

const options = { model: "default", body: { messages: [{ role: "user", content: "hello" }] }, credentials: { apiKey: "fixture" } };
const executor = new MistralVibeExecutor();

// A shebang script is not executable under spawn() without a shell on Windows.
// The launcher is a .cmd there and a mode-700 script everywhere else.
async function writeAcpLauncher(dir, body) {
  if (process.platform === "win32") {
    const script = path.join(dir, "fixture.js");
    const launcher = path.join(dir, "fixture.cmd");
    await writeFile(script, body);
    await writeFile(launcher, `@echo off\r\n"${process.execPath}" "${script}"\r\n`);
    return launcher;
  }
  const binary = path.join(dir, "fixture");
  await writeFile(binary, `#!${process.execPath}\n${body}`, { mode: 0o700 });
  return binary;
}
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
  const marker = path.join(dir, "marker");
  const binary = await writeAcpLauncher(dir, `const fs = require("node:fs");
const send = o => console.log(JSON.stringify(o));
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, params } = JSON.parse(line);
  if (id === 4) return send({ id, result: { configOptions: [{ id: "model", currentValue: params.value }] } });
  if (id === 3) {
    const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: ["ignore", "inherit", "ignore"] });
    fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ parent: process.pid, child: child.pid, home: process.env.HOME }));
    fs.mkdirSync(process.env.HOME + "/readonly", { mode: 0o500 });
    send({ method: "session/update", params: {sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } } } });
  } else send({ id, result: { sessionId: "s" } });
});
`);
  try {
    vi.stubEnv("VIBE_ACP_BIN", binary);
    vi.stubGlobal("fetch", async () => Response.json({ plan_type: "CHAT" }));
    const { response } = await executor.execute({ ...options, model: "deepseek-v4-1-flash-1017", stream: true });
    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("hello");
    await reader.cancel();
    const { parent, child, home } = JSON.parse(await readFile(marker, "utf8"));
    expect(() => process.kill(parent, 0)).toThrow();
    expect(() => process.kill(child, 0)).toThrow();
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

it("aborts a session that never emits a line within the stall window", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vibe-stall-"));
  const binary = await writeAcpLauncher(dir, "process.stdin.resume();\nsetTimeout(() => {}, 30000);\n");
  try {
    vi.stubEnv("VIBE_STALL_TIMEOUT_MS", "200");
    vi.stubEnv("VIBE_ACP_BIN", binary);
    vi.stubGlobal("fetch", async () => Response.json({ plan_type: "CHAT" }));
    const started = Date.now();
    const { response } = await executor.execute(options);
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({ error: { message: "Vibe session stalled without output" } });
    expect(Date.now() - started).toBeLessThan(5000);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("keeps a session whose tokens arrive inside the stall window", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vibe-slow-"));
  const binary = await writeAcpLauncher(dir, `const send = o => console.log(JSON.stringify(o));
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id } = JSON.parse(line);
  if (id !== 3) return send({ id, result: { sessionId: "s" } });
  const chunk = text => send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  chunk("hel");
  setTimeout(() => { chunk("lo"); setTimeout(() => send({ id, result: { stopReason: "end_turn" } }), 400); }, 400);
});
`);
  try {
    vi.stubEnv("VIBE_STALL_TIMEOUT_MS", "500");
    vi.stubEnv("VIBE_ACP_BIN", binary);
    vi.stubGlobal("fetch", async () => Response.json({ plan_type: "CHAT" }));
    const { response } = await executor.execute(options);
    expect(response.status).toBe(200);
    expect((await response.json()).choices[0].message.content).toBe("hello");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("times out plan verification on its own when the caller signal stays open", async () => {
  vi.stubEnv("VIBE_WHOAMI_TIMEOUT_MS", "150");
  vi.stubGlobal("fetch", (_url, init) => new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) reject(signal.reason ?? new Error("aborted"));
    else signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
  }));
  const controller = new AbortController();
  const started = Date.now();
  const { response } = await executor.execute({ ...options, signal: controller.signal });
  expect(controller.signal.aborted).toBe(false);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: { message: "Mistral plan verification unavailable" } });
  expect(Date.now() - started).toBeLessThan(5000);
});

it("reports plan verification outages as 503", async () => {
  vi.stubGlobal("fetch", async () => new Response("down", { status: 500 }));
  const { response } = await executor.execute(options);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: { message: "Mistral plan verification unavailable" } });
});

it("reports whoami network failures as 503, not as an ACP installation problem", async () => {
  vi.stubGlobal("fetch", async () => { throw new TypeError("fetch failed"); });
  const { response } = await executor.execute(options);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: { message: "Mistral plan verification unavailable" } });
});

it("reports a 200 whoami with a non-JSON body as 503", async () => {
  vi.stubGlobal("fetch", async () => new Response("<html>captive portal</html>", { status: 200 }));
  const { response } = await executor.execute(options);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: { message: "Mistral plan verification unavailable" } });
});

async function runFixture(script, extra = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "vibe-fail-"));
  const binary = await writeAcpLauncher(dir, `const send = o => console.log(JSON.stringify(o));
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const packet = JSON.parse(line);
  ${script}
});
`);
  try {
    vi.stubEnv("VIBE_ACP_BIN", binary);
    vi.stubGlobal("fetch", async () => Response.json({ plan_type: "CHAT" }));
    return await executor.execute({ ...options, ...extra });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

it("reports a model the CLI did not select", async () => {
  const { response } = await runFixture(`
    if (packet.id === 4) return send({ id: packet.id, result: { configOptions: [{ id: "model", currentValue: "other" }] } });
    send({ id: packet.id, result: { sessionId: "s" } });
  `, { model: "deepseek-v4-1-flash-1017" });
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: { message: "Vibe did not select the requested model" } });
});

it("reports an RPC error while selecting the model", async () => {
  const { response } = await runFixture(`
    if (packet.id === 4) return send({ id: packet.id, error: { code: -32603, message: "no such model" } });
    send({ id: packet.id, result: { sessionId: "s" } });
  `, { model: "deepseek-v4-1-flash-1017" });
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: { message: "Vibe rejected the model selection" } });
});

it("reports an unexpected stop reason", async () => {
  const { response } = await runFixture(`
    if (packet.id === 3) return send({ id: packet.id, result: { stopReason: "max_tokens" } });
    send({ id: packet.id, result: { sessionId: "s" } });
  `);
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: { message: "Incomplete Vibe response" } });
});

it("reports a session that dies before the first chunk", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vibe-die-"));
  const binary = await writeAcpLauncher(dir, "process.exit(0);\n");
  try {
    vi.stubEnv("VIBE_ACP_BIN", binary);
    vi.stubGlobal("fetch", async () => Response.json({ plan_type: "CHAT" }));
    const { response } = await executor.execute(options);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: { message: "Vibe ACP unavailable or session interrupted" } });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("reports a session that dies after the first chunk on the stream error", async () => {
  const { response } = await runFixture(`
    if (packet.id === 3) {
      send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } } } });
      setTimeout(() => process.exit(0), 30);
      return;
    }
    send({ id: packet.id, result: { sessionId: "s" } });
  `, { stream: true });
  expect(response.status).toBe(200);
  const reader = response.body.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("hello");
  await expect(reader.read()).rejects.toMatchObject({
    status: 502,
    message: "Vibe ACP unavailable or session interrupted",
  });
});

it("reports a rejected ACP request", async () => {
  const { response } = await runFixture(`send({ id: packet.id, error: { code: -32000, message: "no" } });`);
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: { message: "Vibe ACP rejected the request" } });
});

it("aborts a pending first chunk even when a descendant holds stdout open", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vibe-abort-"));
  const marker = path.join(dir, "ready");
  const controller = new AbortController();
  const binary = await writeAcpLauncher(dir, `const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: ["ignore", "inherit", "ignore"] });
require("node:fs").writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ parent: process.pid, child: child.pid, home: process.env.HOME }));
process.stdin.resume();
`);
  try {
    vi.stubEnv("VIBE_ACP_BIN", binary);
    vi.stubGlobal("fetch", async () => Response.json({ plan_type: "CHAT" }));
    const pending = executor.execute({ ...options, signal: controller.signal });
    await vi.waitFor(() => access(marker));
    const { parent, child, home } = JSON.parse(await readFile(marker, "utf8"));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(() => process.kill(parent, 0)).toThrow();
    expect(() => process.kill(child, 0)).toThrow();
    await expect(access(home)).rejects.toThrow();
  } finally {
    controller.abort();
    await rm(dir, { recursive: true, force: true });
  }
});
