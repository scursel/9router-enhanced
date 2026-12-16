// Every usage/probe/reset path used to rebuild the connection policy by hand
// as `{connectionProxyUrl, strictProxy:false}`, which silently dropped the
// operator's isolation: a strict pool could fail, or be unusable, and the
// bearer-carrying request still left over the direct IP (or an HTTPS_PROXY the
// connection never named). The paths pinned here are the real entry points —
// the usage route handler, the Claude reset route, the Claude/Codex lock
// recovery probes and the MiniMax Code quota query — driven through the real
// transport, with the repo-root undici fetch mocked so nothing leaves the
// process and no credential is real.
//
// Pinned:
//   1. strict pool + dead proxy on GET /api/usage/[id] (MiniMax): error, one
//      attempt per endpoint, every attempt through ProxyAgent, zero direct;
//   2. strict pool that is unusable (inactive): refused before any egress;
//   3. HTTPS_PROXY present: still no fallback attempt (disableEnvFallback);
//   4. the success path reads the same proxy and returns quotas;
//   5. a connection without strict configuration keeps the official fail-open
//      behaviour (proxy failure → direct retry);
//   6. Claude lock recovery: strict probe fails closed, keeps the lock and
//      never logs the proxy url;
//   7. Claude lock recovery: a strict probe that proves capacity still clears
//      the lock;
//   8. Claude reset route: strict policy, no direct request, generic error;
//   9. Codex lock recovery: strict probe fails closed and keeps the lock;
//  10. MiniMax Code quota query: strict policy honoured;
//  11. a strict policy never downgrades TLS (no insecure retry);
//  11b. a strict connection never rides a plaintext relay (refused before egress);
//  12. describeEgressError redacts the proxy for a suppressing policy.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockRootUndiciFetch } from "../helpers/undiciFetchMock.js";

const { fetchState, db, logger } = vi.hoisted(() => ({
  fetchState: { impl: null },
  db: { connection: null, connections: [], updates: [] },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

mockRootUndiciFetch((...args) => fetchState.impl(...args));

vi.mock("@/models", () => ({ getProxyPoolById: vi.fn() }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: async () => db.connection,
  getProviderConnections: async () => db.connections,
  updateProviderConnection: async (id, patch) => { db.updates.push({ id, patch }); },
}));
// The routes import this for its global-fetch side effect; every request below
// goes through proxyAwareFetch, so the patch is not needed and would only make
// the mock leaky.
vi.mock("open-sse/index.js", () => ({}));
vi.mock("../../src/sse/utils/logger.js", () => logger);

const PROXY = "http://127.0.0.1:7890";
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
const proxyFailure = () => Object.assign(new Error("proxy tunnel refused"), { code: "ECONNREFUSED" });

const dispatchersOf = (fetchMock) => fetchMock.mock.calls.map(([, opts]) => opts?.dispatcher?.constructor?.name ?? null);
const urlsOf = (fetchMock) => fetchMock.mock.calls.map(([url]) => String(url));
// proxyFetch refreshes the spoofed Claude Code version from the npm registry on
// a credential-free background call that bypasses the policy by design
// (pre-existing, upstream behaviour). Credential-bearing traffic is everything
// else, so the egress assertions run on those calls only.
const isVersionCheck = (url) => String(url).includes("registry.npmjs.org/");
const credentialCalls = (fetchMock) => fetchMock.mock.calls.filter(([url]) => !isVersionCheck(url));
const directCalls = (fetchMock) => credentialCalls(fetchMock)
  .filter(([, opts]) => opts?.dispatcher?.constructor?.name !== "ProxyAgent").length;
// A fresh Response per call: a shared instance would be consumed by the first
// reader (the version check) and fail the second.
const jsonResponse = (payload) => new Response(JSON.stringify(payload), {
  status: 200,
  headers: { "content-type": "application/json" },
});
const callsPerUrl = (fetchMock) => {
  const counts = new Map();
  for (const url of credentialCalls(fetchMock).map(([url]) => String(url))) {
    counts.set(url, (counts.get(url) || 0) + 1);
  }
  return counts;
};

const MINIMAX_QUOTA = {
  model_remains: [
    {
      model_name: "MiniMax-M*",
      current_interval_total_count: 100,
      current_interval_usage_count: 25,
      remains_time: 3_600_000,
      current_weekly_total_count: 1000,
      current_weekly_usage_count: 250,
      weekly_remains_time: 86_400_000,
    },
  ],
};

const loadUsageRoute = async () => (await import("../../src/app/api/usage/[connectionId]/route.js")).GET;
const callUsage = (GET, id = "conn-1") =>
  GET(new Request(`http://localhost/api/usage/${id}`), { params: Promise.resolve({ connectionId: id }) });

const strictPool = (overrides = {}) => ({
  id: "pool-strict",
  isActive: true,
  proxyUrl: PROXY,
  strictProxy: true,
  ...overrides,
});

const minimaxConnection = (providerSpecificData) => ({
  id: "conn-minimax-1",
  provider: "minimax",
  authType: "apikey",
  apiKey: "sk-minimax-fake",
  updatedAt: "2026-12-12T00:00:00.000Z",
  providerSpecificData,
});

const claudeConnection = (providerSpecificData) => ({
  id: "conn-claude-1",
  provider: "claude",
  authType: "oauth",
  isActive: true,
  errorCode: 429,
  accessToken: "fake-claude-access-token",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  "modelLock_claude-opus-4-7": new Date(Date.now() + 3_600_000).toISOString(),
  updatedAt: "2026-12-12T00:00:00.000Z",
  providerSpecificData,
});

describe("probe/reset paths keep the connection's egress policy", () => {
  const savedEnv = { ...process.env };

  // The first import of the usage route transforms its whole module graph
  // (~5s on a cold cache), which pushed the first test past the default 5s
  // timeout. Warm the transform cache once here, under a generous hook
  // timeout; vi.resetModules() in beforeEach still gives each test a fresh
  // module instance, it just no longer pays the transform cost.
  beforeAll(async () => {
    await import("../../src/app/api/usage/[connectionId]/route.js");
  }, 60_000);

  beforeEach(async () => {
    vi.resetModules();
    process.env = { ...savedEnv };
    for (const key of PROXY_ENV_KEYS) delete process.env[key];
    db.connection = null;
    db.connections = [];
    db.updates = [];
    logger.debug.mockReset();
    logger.info.mockReset();
    logger.warn.mockReset();
    logger.error.mockReset();
    const { getProxyPoolById } = await import("@/models");
    getProxyPoolById.mockReset();
    getProxyPoolById.mockResolvedValue(strictPool());
    fetchState.impl = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    fetchState.impl = null;
  });

  afterAll(() => {
    process.env = { ...savedEnv };
  });

  it("refuses a MiniMax read over the direct IP when the strict pool proxy is dead", async () => {
    db.connection = minimaxConnection({ proxyPoolId: "pool-strict" });
    const fetchMock = vi.fn().mockRejectedValue(proxyFailure());
    fetchState.impl = fetchMock;

    const GET = await loadUsageRoute();
    const body = await (await callUsage(GET)).json();

    expect(String(body.message || body.error)).toMatch(/strictProxy|proxy/i);
    // One attempt per usage endpoint and every one of them through the proxy.
    expect(fetchMock).toHaveBeenCalled();
    expect(directCalls(fetchMock)).toBe(0);
    for (const count of callsPerUrl(fetchMock).values()) expect(count).toBe(1);
  });

  it("refuses before any egress when the strict pool cannot be resolved", async () => {
    const { getProxyPoolById } = await import("@/models");
    getProxyPoolById.mockResolvedValue(strictPool({ isActive: false }));
    db.connection = minimaxConnection({ proxyPoolId: "pool-strict" });
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    fetchState.impl = fetchMock;

    const GET = await loadUsageRoute();
    const body = await (await callUsage(GET)).json();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(String(body.message || body.error)).toMatch(/none resolved|strictProxy/i);
  });

  it("does not borrow HTTPS_PROXY for a strict connection", async () => {
    process.env.HTTPS_PROXY = "http://127.0.0.1:1080";
    process.env.HTTP_PROXY = "http://127.0.0.1:1080";
    db.connection = minimaxConnection({ proxyPoolId: "pool-strict" });
    const fetchMock = vi.fn().mockRejectedValue(proxyFailure());
    fetchState.impl = fetchMock;

    const GET = await loadUsageRoute();
    await callUsage(GET);

    // An env fallback would replay the same url a second time (or answer
    // directly); neither may happen.
    for (const count of callsPerUrl(fetchMock).values()) expect(count).toBe(1);
    expect(directCalls(fetchMock)).toBe(0);
  });

  it("reads MiniMax quotas through the strict proxy on the success path", async () => {
    db.connection = minimaxConnection({ proxyPoolId: "pool-strict" });
    const fetchMock = vi.fn(async () => jsonResponse(MINIMAX_QUOTA));
    fetchState.impl = fetchMock;

    const GET = await loadUsageRoute();
    const body = await (await callUsage(GET)).json();

    expect(credentialCalls(fetchMock)).toHaveLength(1);
    expect(dispatchersOf(fetchMock)).toEqual(["ProxyAgent"]);
    expect(Object.keys(body.quotas || {})).toContain("M-series (5h)");
  });

  it("keeps the official fail-open behaviour for a connection without strict configuration", async () => {
    const { getProxyPoolById } = await import("@/models");
    getProxyPoolById.mockResolvedValue(strictPool({ id: "pool-plain", strictProxy: false }));
    db.connection = minimaxConnection({ proxyPoolId: "pool-plain" });
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(proxyFailure())
      .mockImplementation(async () => jsonResponse(MINIMAX_QUOTA));
    fetchState.impl = fetchMock;

    const GET = await loadUsageRoute();
    const body = await (await callUsage(GET)).json();

    // Proxy first, then the documented direct retry that official behaviour keeps.
    expect(dispatchersOf(fetchMock)).toEqual(["ProxyAgent", "Agent"]);
    expect(Object.keys(body.quotas || {})).toContain("M-series (5h)");
  });

  it("keeps the Claude lock when the strict probe cannot reach the proxy", async () => {
    db.connections = [claudeConnection({ proxyPoolId: "pool-strict" })];
    db.connection = db.connections[0];
    const fetchMock = vi.fn().mockRejectedValue(proxyFailure());
    fetchState.impl = fetchMock;

    const { recoverClaudeRateLimitLocks } = await import("../../src/sse/services/claudeQuotaRecovery.js");
    expect(await recoverClaudeRateLimitLocks("claude", "claude-opus-4-7")).toBe(false);

    expect(db.updates).toHaveLength(0);
    expect(directCalls(fetchMock)).toBe(0);
    for (const count of callsPerUrl(fetchMock).values()) expect(count).toBe(1);
    // Strict failures stay quiet: no proxy url may reach the log.
    const logged = [...logger.debug.mock.calls, ...logger.info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls]
      .flat()
      .map((part) => String(part))
      .join("\n");
    expect(logged).not.toContain(PROXY);
  });

  it("clears the Claude lock when the strict probe proves capacity", async () => {
    db.connections = [claudeConnection({ proxyPoolId: "pool-strict" })];
    db.connection = db.connections[0];
    const fetchMock = vi.fn(async () => jsonResponse({
      five_hour: { utilization: 10, resets_at: null },
      seven_day: { utilization: 10, resets_at: null },
    }));
    fetchState.impl = fetchMock;

    const { recoverClaudeRateLimitLocks } = await import("../../src/sse/services/claudeQuotaRecovery.js");
    expect(await recoverClaudeRateLimitLocks("claude", "claude-opus-4-7")).toBe(true);

    expect(credentialCalls(fetchMock)).toHaveLength(1);
    expect(credentialCalls(fetchMock).map(([, opts]) => opts?.dispatcher?.constructor?.name)).toEqual(["ProxyAgent"]);
    expect(db.updates).toHaveLength(1);
    expect(db.updates[0].patch.testStatus).toBe("active");
  });

  it("never issues a direct request from the Claude reset route under a strict pool", async () => {
    db.connection = claudeConnection({ proxyPoolId: "pool-strict" });
    const fetchMock = vi.fn().mockRejectedValue(proxyFailure());
    fetchState.impl = fetchMock;

    const { POST } = await import("../../src/app/api/usage/[connectionId]/claude-reset/route.js");
    const res = await POST(
      { json: async () => ({ grantId: "grant_fake_1" }) },
      { params: Promise.resolve({ connectionId: "conn-claude-1" }) }
    );
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(String(body.error)).toMatch(/strictProxy/i);
    expect(String(body.error)).not.toContain(PROXY);
    expect(directCalls(fetchMock)).toBe(0);
    for (const count of callsPerUrl(fetchMock).values()) expect(count).toBe(1);
  });

  it("keeps the Codex lock when the strict probe cannot reach the proxy", async () => {
    const codexConn = {
      id: "conn-codex-1",
      provider: "codex",
      authType: "oauth",
      isActive: true,
      errorCode: 429,
      accessToken: "fake-codex-access-token",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      "modelLock_gpt-5-codex": new Date(Date.now() + 3_600_000).toISOString(),
      providerSpecificData: { proxyPoolId: "pool-strict" },
    };
    db.connections = [codexConn];
    db.connection = codexConn;
    const fetchMock = vi.fn().mockRejectedValue(proxyFailure());
    fetchState.impl = fetchMock;

    const { recoverCodexRateLimitLocks } = await import("../../src/sse/services/codexQuotaRecovery.js");
    expect(await recoverCodexRateLimitLocks("codex", "gpt-5-codex")).toBe(false);

    expect(db.updates).toHaveLength(0);
    expect(directCalls(fetchMock)).toBe(0);
    for (const count of callsPerUrl(fetchMock).values()) expect(count).toBe(1);
  });

  it("reads the MiniMax Code quota through the strict proxy", async () => {
    const fetchMock = vi.fn().mockRejectedValue(proxyFailure());
    fetchState.impl = fetchMock;
    const { getMiniMaxCodeUsage } = await import("../../open-sse/services/minimaxCodeUsage.js");

    const usage = await getMiniMaxCodeUsage({
      provider: "minimax-code",
      accessToken: "fake-mcode-token",
      providerSpecificData: { realUserID: "42" },
      proxyOptions: {
        connectionProxyEnabled: true,
        connectionProxyUrl: PROXY,
        strictProxy: true,
        suppressErrorLogs: true,
      },
    });

    expect(String(usage.message || "")).toMatch(/strictProxy|proxy/i);
    expect(credentialCalls(fetchMock).length).toBeGreaterThan(0);
    expect(directCalls(fetchMock)).toBe(0);
  });

  it("refuses a plaintext relay for a strict connection before any egress", async () => {
    db.connection = minimaxConnection({ vercelRelayUrl: "http://relay.example.test/proxy", strictProxy: true });
    const fetchMock = vi.fn(async () => jsonResponse(MINIMAX_QUOTA));
    fetchState.impl = fetchMock;

    const GET = await loadUsageRoute();
    const body = await (await callUsage(GET)).json();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(String(body.message || body.error)).toMatch(/HTTPS relay/i);
  });

  it("never downgrades TLS on a strict probe", async () => {
    const certFailure = () => Object.assign(new Error("fetch failed"), { cause: { code: "SELF_SIGNED_CERT_IN_CHAIN" } });
    db.connection = minimaxConnection({ proxyPoolId: "pool-strict" });
    const fetchMock = vi.fn().mockRejectedValue(certFailure());
    fetchState.impl = fetchMock;

    const GET = await loadUsageRoute();
    await callUsage(GET);

    // proxyFetch's documented insecure-TLS retry would replay the same url a
    // second time; a strict policy pins verification instead.
    for (const count of callsPerUrl(fetchMock).values()) expect(count).toBe(1);
  });

  it("redacts the proxy from a suppressing policy's error text", async () => {
    const { describeEgressError } = await import("../../src/lib/network/egressPolicy.js");
    const error = new Error(`connect ECONNREFUSED ${PROXY}`);

    expect(describeEgressError({ suppressErrorLogs: true }, error)).toBe("connect ECONNREFUSED <proxy>");
    expect(describeEgressError({ suppressErrorLogs: false }, error)).toContain(PROXY);
    expect(describeEgressError(null, error)).toContain(PROXY);
  });

  it("builds a fail-open policy for a connection with no proxy at all", async () => {
    const { buildConnectionProxyPolicy, resolveConnectionProxyPolicy } = await import(
      "../../src/lib/network/egressPolicy.js"
    );
    const { resolveConnectionProxyConfig } = await import("../../src/lib/network/connectionProxy.js");

    const policy = await resolveConnectionProxyPolicy({});
    expect(policy).toMatchObject({
      strictProxy: false,
      proxyIntended: false,
      connectionProxyUrl: "",
      proxySource: "none",
    });
    expect(policy.strictTls).toBeUndefined();
    expect(policy.disableEnvFallback).toBeUndefined();

    // An explicit strict request still adds the isolation fields.
    const forced = buildConnectionProxyPolicy(await resolveConnectionProxyConfig({}), { forceStrictProxy: true });
    expect(forced.strictProxy).toBe(true);
    // ...but with nothing intended proxyFetch must not refuse (a caller may set
    // strictProxy to mean "do not replay directly", like the Qoder executor).
    expect(forced.unresolvedRequiredProxy).toBe(false);

    // A connection-level strictProxy (persisted next to proxyPoolId by the
    // provider update route) is configuration too, so resolution keeps it and
    // the probe policy is complete even without a pool flag.
    const connectionLevel = await resolveConnectionProxyPolicy({
      connectionProxyEnabled: true,
      connectionProxyUrl: PROXY,
      strictProxy: true,
    });
    expect(connectionLevel).toMatchObject({
      strictProxy: true,
      proxyIntended: true,
      disableEnvFallback: true,
      strictTls: true,
      requireHttpsRelay: true,
      unresolvedRequiredProxy: false,
    });
  });
});
