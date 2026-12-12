// getProviderCredentials wiring for the Claude/Codex usage-reset probes
// (upstream d70dace4): probe in the background while another account serves,
// wait-and-reselect only when every account is locked, never for providers
// without a recovery hook, and — fork policy — never when the block is the
// local-balance guard, which a usage probe cannot lift. All recovery and DB
// access is mocked; no network, no credentials.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  recoverClaudeRateLimitLocks: vi.fn(),
  recoverCodexRateLimitLocks: vi.fn(),
  isConnectionLocalBalanceExhaustedSync: vi.fn(() => ({ exhausted: false })),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getProviderConnectionById: mocks.getProviderConnectionById,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: async () => ({}),
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/lib/localBalanceGuard.js", () => ({
  preloadLocalBalanceGuard: async () => ({ liveRate: null }),
  isConnectionLocalBalanceExhaustedSync: mocks.isConnectionLocalBalanceExhaustedSync,
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => new Map(),
  getAntigravityModelQuota: () => null,
}));
vi.mock("@/sse/services/claudeQuotaRecovery.js", () => ({
  recoverClaudeRateLimitLocks: mocks.recoverClaudeRateLimitLocks,
}));
vi.mock("@/sse/services/codexQuotaRecovery.js", () => ({
  recoverCodexRateLimitLocks: mocks.recoverCodexRateLimitLocks,
}));
vi.mock("@/sse/utils/logger.js", () => ({
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
}));

const { getProviderCredentials } = await import("@/sse/services/auth.js");

const LOCK_UNTIL = "2099-01-01T00:00:00.000Z";
const okConn = (id = "ok") => ({ id, priority: 1, isActive: true, providerSpecificData: {} });
const lockedConn = (provider, model) => ({
  id: `${provider}-locked`,
  provider,
  isActive: true,
  priority: 1,
  testStatus: "unavailable",
  errorCode: 429,
  lastError: "rate limited",
  providerSpecificData: {},
  [`modelLock_${model}`]: LOCK_UNTIL,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSettings.mockResolvedValue({});
  mocks.updateProviderConnection.mockResolvedValue(undefined);
  mocks.isConnectionLocalBalanceExhaustedSync.mockImplementation(() => ({ exhausted: false }));
  mocks.recoverClaudeRateLimitLocks.mockResolvedValue(false);
  mocks.recoverCodexRateLimitLocks.mockResolvedValue(false);
});

describe("background probes while another account serves", () => {
  it("probes locked Claude accounts without delaying the request", async () => {
    mocks.getProviderConnections.mockResolvedValue([okConn()]);
    // A probe that never resolves must not hold up the served request.
    mocks.recoverClaudeRateLimitLocks.mockImplementation(() => new Promise(() => {}));

    const credentials = await getProviderCredentials("claude", null, "claude-sonnet-5-5");
    expect(credentials.connectionId).toBe("ok");
    expect(mocks.recoverClaudeRateLimitLocks).toHaveBeenCalledWith("claude", "claude-sonnet-5-5");
  });

  it("probes locked Codex accounts in the background too", async () => {
    mocks.getProviderConnections.mockResolvedValue([okConn()]);
    mocks.recoverCodexRateLimitLocks.mockImplementation(() => new Promise(() => {}));

    const credentials = await getProviderCredentials("codex", null, "gpt-5.5");
    expect(credentials.connectionId).toBe("ok");
    expect(mocks.recoverCodexRateLimitLocks).toHaveBeenCalledWith("codex", "gpt-5.5");
  });

  it("does not probe providers without a recovery hook", async () => {
    mocks.getProviderConnections.mockResolvedValue([okConn()]);
    await getProviderCredentials("glm");
    expect(mocks.recoverClaudeRateLimitLocks).not.toHaveBeenCalled();
    expect(mocks.recoverCodexRateLimitLocks).not.toHaveBeenCalled();
  });

  it("a failing background probe never breaks the served request", async () => {
    mocks.getProviderConnections.mockResolvedValue([okConn()]);
    mocks.recoverClaudeRateLimitLocks.mockRejectedValue(new Error("usage endpoint down"));

    const credentials = await getProviderCredentials("claude", null, "claude-sonnet-5-5");
    expect(credentials.connectionId).toBe("ok");
    // Let the swallowed rejection settle inside this test, not the suite.
    await Promise.resolve();
    await Promise.resolve();
  });
});

describe("all accounts locked: wait, then reselect", () => {
  it("awaits the Claude probe and reselects once a lock clears", async () => {
    const locked = lockedConn("claude", "claude-sonnet-5-5");
    const cleared = { ...locked, testStatus: "active", errorCode: null, lastError: null, "modelLock_claude-sonnet-5-5": null };
    mocks.getProviderConnections
      .mockResolvedValueOnce([locked])
      .mockResolvedValue([cleared]);
    mocks.recoverClaudeRateLimitLocks.mockResolvedValue(true);

    const credentials = await getProviderCredentials("claude", null, "claude-sonnet-5-5");
    expect(credentials).toMatchObject({ connectionId: "claude-locked", availableAccountCount: 1 });
    expect(mocks.recoverClaudeRateLimitLocks).toHaveBeenCalledTimes(1);
  });

  it("returns the allRateLimited answer unchanged when the probe clears nothing", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConn("codex", "gpt-5.5")]);
    mocks.recoverCodexRateLimitLocks.mockResolvedValue(false);

    const credentials = await getProviderCredentials("codex", null, "gpt-5.5");
    expect(credentials).toMatchObject({ allRateLimited: true });
    expect(mocks.recoverCodexRateLimitLocks).toHaveBeenCalledTimes(1);
  });

  it("does not probe when every account is blocked by the local balance guard (fork policy)", async () => {
    mocks.getProviderConnections.mockResolvedValue([okConn("budget-1")]);
    mocks.isConnectionLocalBalanceExhaustedSync.mockImplementation(() => ({
      exhausted: true,
      summary: "local balance limit reached",
    }));

    const credentials = await getProviderCredentials("claude", null, "claude-sonnet-5-5");
    expect(credentials).toMatchObject({ allRateLimited: true, budgetExhausted: true });
    expect(mocks.recoverClaudeRateLimitLocks).not.toHaveBeenCalled();
    expect(mocks.recoverCodexRateLimitLocks).not.toHaveBeenCalled();
  });
});
