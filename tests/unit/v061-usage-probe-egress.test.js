// Usage probes and provider refresh must keep the caller's network policy, all
// offline (root undici mocked; no socket, no real credential).
//
// Pinned here:
//   1. MiniMax usage for a strictProxy connection reads through the proxy only —
//      a dead proxy returns an error and never issues a direct request;
//   2. the Claude usage probe rides a relay and enforces the https-only guard,
//      so a relay-configured deployment never dials api.anthropic.com;
//   3. the Claude OAuth lock probe resolves the connection's egress policy and
//      hands it to both the refresh and the usage read, keeping an explicitly
//      configured isolation (strictProxy/strictTls/disableEnvFallback/log
//      suppression) while a connection that never asked for isolation keeps the
//      official fail-open recovery behaviour;
//   4. a probe that cannot prove capacity keeps the model lock.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockRootUndiciFetch } from "../helpers/undiciFetchMock.js";

const { fetchState, recovery, usageMock } = vi.hoisted(() => ({
  fetchState: { impl: null },
  recovery: { connections: [], updates: [], refreshed: [] },
  usageMock: { getClaudeUsage: null },
}));

mockRootUndiciFetch((...args) => fetchState.impl(...args));

// The recovery module talks to the DB, token refresh and the Claude usage
// reader; all three are stubbed so only the network shape is under test.
vi.mock("open-sse/services/usage/claude.js", () => ({
  getClaudeUsage: (...args) => usageMock.getClaudeUsage(...args),
}));
vi.mock("../../src/lib/localDb.js", () => ({
  getProviderConnections: async () => recovery.connections,
  // The Claude probe releases through releaseRateLimitFromUsage, which re-reads
  // the connection by id before clearing (fresh-429 guard) — mirror the real
  // localDb shape so the re-read resolves the same locked connection.
  getProviderConnectionById: async (id) => recovery.connections.find((c) => String(c.id) === String(id)) ?? null,
  updateProviderConnection: async (id, patch) => { recovery.updates.push({ id, patch }); },
}));
vi.mock("../../src/app/api/usage/[connectionId]/route.js", () => ({
  refreshAndUpdateCredentials: async (connection, force, proxyOptions) => {
    recovery.refreshed.push({ id: connection.id, force, proxyOptions });
    return { connection, refreshed: false };
  },
}));
vi.mock("../../src/sse/utils/logger.js", () => ({
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
}));

const PROXY = "http://127.0.0.1:7890";
const RELAY = "https://relay.example.test/proxy";
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
const proxyFailure = () => Object.assign(new Error("proxy tunnel refused"), { code: "ECONNREFUSED" });

const dispatchersOf = (fetchMock) => fetchMock.mock.calls.map(([, opts]) => opts?.dispatcher?.constructor?.name ?? null);
const urlsOf = (fetchMock) => fetchMock.mock.calls.map(([url]) => String(url));

describe("v0.6.1 usage probes and refresh keep the connection's egress policy", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...savedEnv };
    for (const key of PROXY_ENV_KEYS) delete process.env[key];
    recovery.connections = [];
    recovery.updates = [];
    recovery.refreshed = [];
    fetchState.impl = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    usageMock.getClaudeUsage = vi.fn().mockResolvedValue({ plan: "Claude Code", quotas: { "session (5h)": { used: 10 } } });
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    fetchState.impl = null;
  });

  afterAll(() => {
    process.env = { ...savedEnv };
  });

  it("MiniMax usage with strictProxy fails closed instead of reading over a direct IP", async () => {
    const fetchMock = vi.fn().mockRejectedValue(proxyFailure());
    fetchState.impl = fetchMock;
    const { getMiniMaxUsage } = await import("../../open-sse/services/usage/minimax.js");

    const usage = await getMiniMaxUsage("sk-minimax-fake", "minimax", {
      connectionProxyEnabled: true,
      connectionProxyUrl: PROXY,
      strictProxy: true,
    });

    expect(usage.message || usage.error).toBeTruthy();
    expect(fetchMock).toHaveBeenCalled();
    expect(dispatchersOf(fetchMock).every((name) => name === "ProxyAgent")).toBe(true);
  });

  it("a plain-http relay is refused before any request leaves (https-only guard)", async () => {
    // The guard that keeps a relay deployment from downgrading is in
    // proxyAwareFetch, which every Claude/MiniMax probe and refresh path uses.
    const insecure = vi.fn(async () => new Response("{}", { status: 200 }));
    fetchState.impl = insecure;
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");

    await expect(proxyAwareFetch("https://api.anthropic.com/api/oauth/usage", { method: "GET" }, {
      vercelRelayUrl: "http://relay.example.test/proxy",
      requireHttpsRelay: true,
    })).rejects.toThrow(/HTTPS relay URL is required/);

    expect(insecure).not.toHaveBeenCalled();
  });

  it("the Claude lock probe hands the connection's proxy policy to refresh and usage", async () => {
    const { recoverClaudeRateLimitLocks } = await import("../../src/sse/services/claudeQuotaRecovery.js");

    recovery.connections = [{
      id: "conn-claude-locked",
      provider: "claude",
      authType: "oauth",
      isActive: true,
      errorCode: 429,
      "modelLock_claude-opus-4-7": new Date(Date.now() + 3_600_000).toISOString(),
      accessToken: "fake-access-token",
      providerSpecificData: { connectionProxyEnabled: true, connectionProxyUrl: PROXY },
    }];

    const recovered = await recoverClaudeRateLimitLocks("claude", "claude-opus-4-7");

    expect(recovered).toBe(true);
    expect(usageMock.getClaudeUsage).toHaveBeenCalledTimes(1);
    expect(usageMock.getClaudeUsage.mock.calls[0][1]).toMatchObject({
      connectionProxyEnabled: true,
      connectionProxyUrl: PROXY,
      // No isolation was configured on this connection, so the official
      // recovery behaviour stands: a failed proxy may fall back to direct.
      strictProxy: false,
    });
    expect(usageMock.getClaudeUsage.mock.calls[0][1].disableEnvFallback).toBeUndefined();
    expect(recovery.refreshed[0].proxyOptions).toMatchObject({ connectionProxyUrl: PROXY });
    expect(recovery.updates[0].patch.testStatus).toBe("active");
  });

  it("keeps an explicitly configured isolation on the Claude lock probe", async () => {
    const { recoverClaudeRateLimitLocks } = await import("../../src/sse/services/claudeQuotaRecovery.js");

    recovery.connections = [{
      id: "conn-claude-strict",
      provider: "claude",
      authType: "oauth",
      isActive: true,
      errorCode: 429,
      "modelLock_claude-opus-4-7": new Date(Date.now() + 3_600_000).toISOString(),
      accessToken: "fake-access-token-strict",
      // Persisted connection-level isolation (stored next to proxyPoolId by the
      // provider update route).
      providerSpecificData: { connectionProxyEnabled: true, connectionProxyUrl: PROXY, strictProxy: true },
    }];

    expect(await recoverClaudeRateLimitLocks("claude", "claude-opus-4-7")).toBe(true);

    // Refresh and usage read get the same complete policy: no direct fallback,
    // no env proxy, no insecure-TLS downgrade, and no transport detail in logs.
    for (const policy of [recovery.refreshed[0].proxyOptions, usageMock.getClaudeUsage.mock.calls[0][1]]) {
      expect(policy).toMatchObject({
        connectionProxyEnabled: true,
        connectionProxyUrl: PROXY,
        strictProxy: true,
        disableEnvFallback: true,
        suppressErrorLogs: true,
        strictTls: true,
        proxyIntended: true,
        unresolvedRequiredProxy: false,
      });
    }
  });

  it("a probe that cannot prove capacity keeps the lock", async () => {
    const { recoverClaudeRateLimitLocks } = await import("../../src/sse/services/claudeQuotaRecovery.js");

    recovery.connections = [{
      id: "conn-claude-still-limited",
      provider: "claude",
      authType: "oauth",
      isActive: true,
      errorCode: 429,
      "modelLock_claude-opus-4-7": new Date(Date.now() + 3_600_000).toISOString(),
      accessToken: "fake-access-token",
      providerSpecificData: { connectionProxyEnabled: true, connectionProxyUrl: PROXY },
    }];

    usageMock.getClaudeUsage = vi.fn().mockResolvedValue({
      plan: "Claude Code",
      quotas: { "session (5h)": { used: 100 }, "weekly (7d)": { used: 100 } },
    });
    expect(await recoverClaudeRateLimitLocks("claude", "claude-opus-4-7")).toBe(false);
    expect(recovery.updates).toHaveLength(0);

    // A transport that throws is not read as "quota is back".
    usageMock.getClaudeUsage = vi.fn().mockRejectedValue(proxyFailure());
    expect(await recoverClaudeRateLimitLocks("claude", "claude-opus-4-7")).toBe(false);
    expect(recovery.updates).toHaveLength(0);
  });
});
