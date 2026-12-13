import { describe, it, expect, vi } from "vitest";

import { CursorExecutor } from "../../open-sse/executors/cursor.js";

const credentials = {
  accessToken: "test-token",
  providerSpecificData: { machineId: "a".repeat(64) },
};

function stubSession(executor) {
  let opened = 0;
  const connect = vi.fn(() => {
    opened += 1;
    return {
      responseHeaders: Promise.resolve({ ":status": 200 }),
      write() {},
      end() {},
      close() {},
      async read() { return { value: undefined, done: true }; },
    };
  });
  executor.openAgentHttp2Stream = connect;
  return { connect, opened: () => opened };
}

async function runAgent(executor, proxyOptions) {
  return executor.executeAgent({
    model: "gpt-5.2",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: false,
    credentials,
    proxyOptions,
  });
}

describe("Cursor AgentService strict-proxy policy guard", () => {
  it("refuses to open any h2 session when a strict proxy is intended but unresolved", async () => {
    const executor = new CursorExecutor();
    const { connect } = stubSession(executor);
    await expect(runAgent(executor, {
      strictProxy: true,
      proxyPoolId: "pool-1",
      connectionProxyEnabled: true,
      connectionProxyUrl: "", // pool drained/inactive: nothing resolves
    })).rejects.toThrow(/strict proxy/u);
    expect(connect).not.toHaveBeenCalled();
  });

  it("fails closed when a strict pool id is present even without an explicit url", async () => {
    const executor = new CursorExecutor();
    const { connect } = stubSession(executor);
    await expect(runAgent(executor, {
      strictProxy: true,
      proxyPoolId: "pool-1",
    })).rejects.toThrow(/strict proxy/u);
    expect(connect).not.toHaveBeenCalled();
  });

  it("opens the h2 session through the resolved proxy when strict and a url is set", async () => {
    const executor = new CursorExecutor();
    const { connect } = stubSession(executor);
    await expect(runAgent(executor, {
      strictProxy: true,
      enabled: true,
      url: "http://127.0.0.1:9",
    })).resolves.toBeTruthy();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect.mock.calls[0][3]).toBe("http://127.0.0.1:9");
  });

  it("opens the h2 session through connectionProxyUrl when that pool is strict", async () => {
    const executor = new CursorExecutor();
    const { connect } = stubSession(executor);
    await expect(runAgent(executor, {
      strictProxy: true,
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://user:secret@10.0.128.91:8891",
    })).resolves.toBeTruthy();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect.mock.calls[0][3]).toBe("http://user:secret@10.0.128.91:8891");
  });

  it("fails closed when noProxy excludes the agent host", async () => {
    const executor = new CursorExecutor();
    const { connect } = stubSession(executor);
    await expect(runAgent(executor, {
      strictProxy: true,
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:9",
      connectionNoProxy: "*",
    })).rejects.toThrow(/strict proxy/u);
    expect(connect).not.toHaveBeenCalled();
  });

  it("non-strict proxy options keep today's direct h2 behavior", async () => {
    const executor = new CursorExecutor();
    const { connect } = stubSession(executor);
    await expect(runAgent(executor, {
      strictProxy: false,
      proxyPoolId: "pool-1",
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:9",
    })).resolves.toBeTruthy();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect.mock.calls[0][3] ?? null).toBeNull();
  });

  it("no proxy options at all keeps the direct h2 path", async () => {
    const executor = new CursorExecutor();
    const { connect } = stubSession(executor);
    await expect(runAgent(executor, null)).resolves.toBeTruthy();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect.mock.calls[0][3] ?? null).toBeNull();
  });

  it("strict without any proxy intent is not blocked (nothing to honor)", async () => {
    const executor = new CursorExecutor();
    const { connect } = stubSession(executor);
    await expect(runAgent(executor, { strictProxy: true })).resolves.toBeTruthy();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect.mock.calls[0][3] ?? null).toBeNull();
  });

  it("a vercel-style relay is exempt: it rides fetch, not the h2 duplex", async () => {
    const executor = new CursorExecutor();
    const { connect } = stubSession(executor);
    await expect(runAgent(executor, {
      strictProxy: true,
      proxyPoolId: "relay-1",
      vercelRelayUrl: "https://relay.example/",
    })).resolves.toBeTruthy();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect.mock.calls[0][3] ?? null).toBeNull();
  });

  // Aligned with proxyFetch.js: a strict pool that failed to resolve surfaces
  // as proxyIntended / unresolvedRequiredProxy / proxySource:"error" with no
  // URL. The Cursor guard must fail closed on those signals alone instead of
  // opening a direct h2 socket.
  it.each([
    ["proxyIntended", { proxyIntended: true }],
    ["unresolvedRequiredProxy", { unresolvedRequiredProxy: true }],
    ["proxySource error", { proxySource: "error" }],
  ])("fails closed on %s even with no proxy url configured", async (_label, extra) => {
    const executor = new CursorExecutor();
    const { connect } = stubSession(executor);
    await expect(runAgent(executor, { strictProxy: true, ...extra })).rejects.toThrow(/strict proxy/u);
    expect(connect).not.toHaveBeenCalled();
  });

  // M1: refreshCredentials must fail closed under an unresolved strict
  // proxy instead of falling back to a direct fetch to the token endpoint
  // (which would leak the host IP).
  it.each([
    ["strict proxy with empty connectionProxyUrl", { strictProxy: true, connectionProxyUrl: "" }],
    ["strict proxy with a pool id but no resolved url", { strictProxy: true, connectionProxyUrl: "", connectionProxyPoolId: "pool-1" }],
    ["strict proxy without any proxy url field", { strictProxy: true }],
    ["unresolvedRequiredProxy", { unresolvedRequiredProxy: true, connectionProxyUrl: "" }],
    ["proxySource error", { proxySource: "error", connectionProxyUrl: "" }],
  ])("refreshCredentials fails closed (%s): returns null and makes no network call", async (_label, proxyPsd) => {
    const { generateDpopKey } = await import("../../open-sse/utils/dpop.js");
    const fetchMock = vi.fn(async () => { throw new Error("network must not be called"); });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const executor = new CursorExecutor();
      const result = await executor.refreshCredentials({
        refreshToken: "session_rt_refresh",
        providerSpecificData: {
          dpopJwk: await generateDpopKey(),
          ...proxyPsd,
        },
      }, { warn: vi.fn() });
      expect(result).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("execute() routes the failure through its connection_error envelope", async () => {
    const executor = new CursorExecutor();
    stubSession(executor);
    const result = await executor.execute({
      model: "gpt-5.2",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials,
      proxyOptions: { strictProxy: true, proxyPoolId: "pool-1" },
    });
    expect(result.response.status).toBeGreaterThanOrEqual(500);
    const payload = await result.response.json();
    expect(payload.error.message).toMatch(/strict proxy/u);
    expect(payload.error.type).toBe("connection_error");
  });
});
