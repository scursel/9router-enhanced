// Task 2 — extracted eligibility/credentials helpers from auth.js.
// evaluateConnectionEligibility: structural beats blocked; order pinned.
// listProbeAccounts: probe account listing (no mutex/sticky/recovery writes).

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  connections: [],
  updateFn: vi.fn(async () => ({})),
  settings: {},
  proxyPools: [],
  pickProxy: vi.fn(() => "picked-pool"),
  blockedBreakers: new Set(),
  budgetExhaustedIds: new Set(),
  quotaCache: null,
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async (filter) =>
    h.connections.filter((c) => !filter?.isActive || c.isActive),
  validateApiKey: async () => true,
  updateProviderConnection: h.updateFn,
  getSettings: async () => h.settings,
  getProxyPools: async () => h.proxyPools,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: async (arg) => ({
    connectionProxyEnabled: false,
    connectionProxyUrl: "",
    connectionNoProxy: "",
    proxyPoolId: arg?.proxyPoolId || arg?.connectionProxyPoolId || null,
    vercelRelayUrl: "",
    strictProxy: false,
  }),
  pickProxyPoolId: h.pickProxy,
}));
vi.mock("@/lib/localBalanceGuard.js", () => ({
  preloadLocalBalanceGuard: async () => ({ liveRate: null }),
  isConnectionLocalBalanceExhaustedSync: (c) =>
    h.budgetExhaustedIds.has(c.id)
      ? { exhausted: true, summary: "limit reached" }
      : { exhausted: false },
}));
vi.mock("open-sse/utils/circuitBreaker.js", () => ({
  buildAccountBreakerName: ({ connectionId, model }) => `br:${connectionId}:${model}`,
  isBlocked: (name) => h.blockedBreakers.has(name),
  getRetryAfterMs: () => 0,
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => h.quotaCache,
  getAntigravityModelQuota: (q, m) => q?.[m] ?? null,
}));
vi.mock("@/sse/services/codexQuotaRecovery.js", () => ({
  recoverCodexRateLimitLocks: async () => false,
}));
vi.mock("@/sse/services/claudeQuotaRecovery.js", () => ({
  recoverClaudeRateLimitLocks: async () => false,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug() {}, info() {}, warn() {}, error() {} }));

const { evaluateConnectionEligibility, buildCredentialsFromConnection, listProbeAccounts, hasUsableAccount, getProviderCredentials } =
  await import("@/sse/services/auth.js");

const future = () => new Date(Date.now() + 3600_000).toISOString();
const conn = (over = {}) => ({
  id: "c1", provider: "cline", isActive: true, apiKey: "k1",
  name: "Account 1", providerSpecificData: {}, ...over,
});
const baseCtx = (over = {}) => ({
  providerId: "cline", model: "m1", requestedModel: "m1",
  excludeSet: new Set(), antigravityQuotaCache: null,
  azurePoolOwnsModel: false, localBalanceLiveRate: null, ...over,
});

beforeEach(() => {
  h.connections = [];
  h.settings = {};
  h.proxyPools = [];
  h.blockedBreakers.clear();
  h.budgetExhaustedIds.clear();
  h.quotaCache = null;
  h.updateFn.mockClear();
  h.pickProxy.mockClear();
});

describe("evaluateConnectionEligibility", () => {
  it("plain connection is eligible", () => {
    expect(evaluateConnectionEligibility(conn(), baseCtx())).toEqual({ eligible: true });
  });

  it("excluded → structural/excluded, and beats blocked (locked)", () => {
    const c = conn({ modelLock_m1: future() });
    const r = evaluateConnectionEligibility(c, baseCtx({ excludeSet: new Set(["c1"]) }));
    expect(r).toMatchObject({ eligible: false, kind: "structural", reasonCode: "excluded" });
  });

  it("azure pool not owning the model → structural; owning pool eligible", () => {
    const poolConn = conn({
      providerSpecificData: { deploymentMode: "pool", enabledModels: ["dep-a"] },
    });
    const miss = evaluateConnectionEligibility(poolConn, baseCtx({ providerId: "azure", model: "dep-b", requestedModel: "dep-b", azurePoolOwnsModel: true }));
    expect(miss).toMatchObject({ eligible: false, kind: "structural" });
    const hit = evaluateConnectionEligibility(poolConn, baseCtx({ providerId: "azure", model: "dep-a", requestedModel: "dep-a", azurePoolOwnsModel: true }));
    expect(hit).toEqual({ eligible: true });
  });

  it("azure single deployment not owning while a pool owns it → structural", () => {
    const single = conn({ providerSpecificData: { deploymentMode: "single", deployment: "dep-a" } });
    const r = evaluateConnectionEligibility(single, baseCtx({ providerId: "azure", model: "dep-b", requestedModel: "dep-b", azurePoolOwnsModel: true }));
    expect(r).toMatchObject({ eligible: false, kind: "structural" });
  });

  it("codex enabledModels uses requestedModel, not the resolved model", () => {
    const c = conn({ providerSpecificData: { enabledModels: ["resolved-id"] } });
    const r = evaluateConnectionEligibility(c, baseCtx({
      providerId: "codex", model: "resolved-id", requestedModel: "req-id",
    }));
    expect(r).toMatchObject({ eligible: false, kind: "structural" });
    const ok = evaluateConnectionEligibility(c, baseCtx({
      providerId: "codex", model: "resolved-id", requestedModel: "resolved-id",
    }));
    expect(ok).toEqual({ eligible: true });
  });

  it("structural beats blocked: codex not-enabled + locked → structural", () => {
    const c = conn({ providerSpecificData: { enabledModels: ["other"] }, modelLock_m1: future() });
    const r = evaluateConnectionEligibility(c, baseCtx({ providerId: "codex" }));
    expect(r).toMatchObject({ eligible: false, kind: "structural" });
  });

  it("model lock → blocked/cooldown (beats quota and billing)", () => {
    const c = conn({ modelLock_m1: future() });
    h.budgetExhaustedIds.add("c1");
    const r = evaluateConnectionEligibility(c, baseCtx());
    expect(r).toMatchObject({ eligible: false, kind: "blocked", reasonCode: "cooldown" });
  });

  it("antigravity quota exhausted → blocked/quota (beats billing)", () => {
    h.budgetExhaustedIds.add("c1");
    h.quotaCache = new Map([["c1", { m1: { remainingPercentage: 0, resetAt: future() } }]]);
    const r = evaluateConnectionEligibility(conn(), baseCtx({
      providerId: "antigravity",
      antigravityQuotaCache: h.quotaCache,
    }));
    expect(r).toMatchObject({ eligible: false, kind: "blocked", reasonCode: "quota" });
  });

  it("local balance exhausted → blocked/billing with summary", () => {
    h.budgetExhaustedIds.add("c1");
    const r = evaluateConnectionEligibility(conn(), baseCtx());
    expect(r).toMatchObject({ eligible: false, kind: "blocked", reasonCode: "billing", summary: "limit reached" });
  });

  it("breaker open → blocked/cooldown", () => {
    h.blockedBreakers.add("br:c1:m1");
    const r = evaluateConnectionEligibility(conn(), baseCtx());
    expect(r).toMatchObject({ eligible: false, kind: "blocked", reasonCode: "cooldown" });
  });
});

describe("buildCredentialsFromConnection", () => {
  it("builds the credentials object with proxy fields and availableAccountCount", async () => {
    const c = conn({ accessToken: "AT", authType: "oauth", testStatus: "ok" });
    const creds = await buildCredentialsFromConnection(c, { availableAccountCount: 2 });
    expect(creds).toMatchObject({
      authType: "oauth", accessToken: "AT", connectionId: "c1",
      availableAccountCount: 2, testStatus: "ok",
    });
    expect(creds._connection).toBe(c);
    expect(creds.providerSpecificData.connectionProxyEnabled).toBe(false);
  });
});

describe("listProbeAccounts", () => {
  it("2 active + 1 inactive → 2 accounts; locked → veto cooldown; credential-less → veto auth", async () => {
    h.connections = [
      conn({ id: "a1", apiKey: "k1" }),
      conn({ id: "a2", apiKey: "", accessToken: "AT2" }),
      conn({ id: "a3", isActive: false, apiKey: "k3" }),
      conn({ id: "a4", apiKey: "k4", modelLock_m1: future() }),
      conn({ id: "a5", apiKey: "", accessToken: "", refreshToken: "" }),
    ];
    const { accounts, vetoes, noAuth } = await listProbeAccounts("cline", "m1", { requestedModel: "m1" });
    expect(noAuth).toBe(false);
    expect(accounts.map((a) => a.connection.id)).toEqual(["a1", "a2"]);
    expect(accounts[0].credentials.connectionId).toBe("a1");
    expect(vetoes).toEqual(
      expect.arrayContaining([
        { connectionId: "a4", reasonCode: "cooldown" },
        { connectionId: "a5", reasonCode: "auth" },
      ]),
    );
    expect(h.updateFn).not.toHaveBeenCalled();
  });

  it("structural-ineligible connections are dropped silently (no veto)", async () => {
    h.connections = [
      conn({ id: "x1", providerSpecificData: { enabledModels: ["other"] } }),
      conn({ id: "x2" }),
    ];
    const { accounts, vetoes } = await listProbeAccounts("codex", "m1", { requestedModel: "m1" });
    expect(accounts.map((a) => a.connection.id)).toEqual(["x2"]);
    expect(vetoes).toEqual([]);
  });

  it("noAuth provider → one synthetic account using override.proxyPoolId directly (no pickProxyPoolId)", async () => {
    h.settings = { providerStrategies: { opencode: { proxyPoolId: "pool-1", rotateStrategy: "round-robin" } } };
    h.proxyPools = [{ id: "pool-1", proxyUrl: "http://proxy.test" }];
    const { accounts, vetoes, noAuth } = await listProbeAccounts("opencode", "m1", {});
    expect(noAuth).toBe(true);
    expect(accounts).toHaveLength(1);
    expect(vetoes).toEqual([]);
    expect(h.pickProxy).not.toHaveBeenCalled();
    expect(accounts[0].credentials.providerSpecificData.connectionProxyPoolId).toBe("pool-1");
  });
});

describe("hasUsableAccount", () => {
  it("noAuth provider → true without connections", async () => {
    h.connections = [];
    expect(await hasUsableAccount("opencode")).toBe(true);
  });

  it("non-noAuth: false with no active connection, true with one", async () => {
    h.connections = [conn({ id: "i1", isActive: false })];
    expect(await hasUsableAccount("cline")).toBe(false);
    h.connections = [conn({ id: "i2" })];
    expect(await hasUsableAccount("cline")).toBe(true);
  });
});

describe("routing regression (getProviderCredentials)", () => {
  it("fill-first picks the first eligible connection and reports availableAccountCount", async () => {
    h.connections = [
      conn({ id: "r1", modelLock_m1: future() }),
      conn({ id: "r2", apiKey: "k2" }),
      conn({ id: "r3", apiKey: "k3" }),
    ];
    const creds = await getProviderCredentials("cline", null, "m1");
    expect(creds.connectionId).toBe("r2");
    expect(creds.availableAccountCount).toBe(2);
  });
});
