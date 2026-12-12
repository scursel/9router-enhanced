// Claude/Codex 429-lock recovery in src/sse (upstream 33d105a4 + d70dace4,
// adapted to this fork): the Claude probe releases through
// src/lib/rateLimitRelease.js, the Codex probe is throttled to one usage read
// per connection per 3 min, and markAccountUnavailable must not truncate
// Claude's exact upstream reset to the generic 30 min cap. Every upstream
// call is mocked — no network, no credentials.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  refreshAndUpdateCredentials: vi.fn(),
  getCodexUsage: vi.fn(),
  getClaudeUsage: vi.fn(),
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
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => new Map(),
  getAntigravityModelQuota: () => null,
}));
vi.mock("@/sse/utils/logger.js", () => ({
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
}));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({
  refreshAndUpdateCredentials: mocks.refreshAndUpdateCredentials,
}));
vi.mock("open-sse/services/usage.js", () => ({
  getCodexUsage: mocks.getCodexUsage,
  getCodexRateLimitResetCredits: vi.fn(),
  consumeCodexRateLimitResetCredit: vi.fn(),
  consumeClaudeResetGrant: vi.fn(),
  getUsageForProvider: vi.fn(),
}));
vi.mock("open-sse/services/usage/claude.js", () => ({
  getClaudeUsage: mocks.getClaudeUsage,
}));

const MIN = 60_000;
const at = (ms) => new Date(Date.now() + ms).toISOString();
const LOCK_UNTIL = "2099-01-01T00:00:00.000Z";

const claudeUsage = (overrides = {}) => ({
  plan: "Claude Code",
  quotas: {
    "session (5h)": { used: 10, remainingPercentage: 90 },
    "weekly (7d)": { used: 20, remainingPercentage: 80 },
    "weekly fable (7d)": { used: 0, remainingPercentage: 100 },
  },
  ...overrides,
});

function lockedClaude(overrides = {}) {
  return {
    id: "claude-1",
    provider: "claude",
    authType: "oauth",
    accessToken: "fake-access-token",
    isActive: true,
    testStatus: "unavailable",
    errorCode: 429,
    lastError: "rate limited",
    lastErrorAt: at(-10 * MIN),
    providerSpecificData: {},
    "modelLock_claude-sonnet-5-5": LOCK_UNTIL,
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useRealTimers();
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.getSettings.mockResolvedValue({ providerStrategies: {} });
  mocks.refreshAndUpdateCredentials.mockImplementation(async (connection) => ({ connection, refreshed: false }));
  mocks.updateProviderConnection.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Claude usage lock recovery (src/sse)", () => {
  it("releases the lock when the live usage read shows capacity for the model", async () => {
    const conn = lockedClaude();
    mocks.getProviderConnections.mockResolvedValue([conn]);
    mocks.getProviderConnectionById.mockResolvedValue(conn);
    mocks.getClaudeUsage.mockResolvedValue(claudeUsage());

    const { recoverClaudeRateLimitLocks } = await import("@/sse/services/claudeQuotaRecovery.js");
    await expect(recoverClaudeRateLimitLocks("claude", "claude-sonnet-5-5")).resolves.toBe(true);

    expect(mocks.getClaudeUsage).toHaveBeenCalledWith("fake-access-token", expect.objectContaining({ strictProxy: false }), { force: true });
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("claude-1", {
      "modelLock_claude-sonnet-5-5": null,
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0,
    });
  });

  it("releases only the requested model's lock while another window stays exhausted", async () => {
    const conn = lockedClaude({
      "modelLock_claude-fable-5-2": LOCK_UNTIL,
      providerSpecificData: {},
    });
    mocks.getProviderConnections.mockResolvedValue([conn]);
    mocks.getProviderConnectionById.mockResolvedValue(conn);
    // Fable weekly still exhausted: its lock (and the error status) must stay.
    mocks.getClaudeUsage.mockResolvedValue(claudeUsage({
      quotas: {
        "session (5h)": { used: 10, remainingPercentage: 90 },
        "weekly (7d)": { used: 20, remainingPercentage: 80 },
        "weekly fable (7d)": { used: 100, remainingPercentage: 0 },
      },
    }));

    const { recoverClaudeRateLimitLocks } = await import("@/sse/services/claudeQuotaRecovery.js");
    await expect(recoverClaudeRateLimitLocks("claude", "claude-sonnet-5-5")).resolves.toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("claude-1", { "modelLock_claude-sonnet-5-5": null });
  });

  it.each([
    ["the session window is still exhausted", claudeUsage({
      quotas: {
        "session (5h)": { used: 100, remainingPercentage: 0 },
        "weekly (7d)": { used: 20, remainingPercentage: 80 },
      },
    })],
    ["the usage read is a soft failure", { message: "Claude connected. Unable to fetch usage: boom" }],
    ["the payload is not a Claude Code plan", { plan: "Other", quotas: { "session (5h)": { used: 0 } } }],
  ])("keeps the lock when %s", async (_label, usage) => {
    const conn = lockedClaude();
    mocks.getProviderConnections.mockResolvedValue([conn]);
    mocks.getProviderConnectionById.mockResolvedValue(conn);
    mocks.getClaudeUsage.mockResolvedValue(usage);

    const { recoverClaudeRateLimitLocks } = await import("@/sse/services/claudeQuotaRecovery.js");
    await expect(recoverClaudeRateLimitLocks("claude", "claude-sonnet-5-5")).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("keeps the lock when a new 429 lands while the usage read is in flight", async () => {
    let stored = lockedClaude();
    mocks.getProviderConnections.mockResolvedValue([stored]);
    mocks.getProviderConnectionById.mockImplementation(async () => stored);
    mocks.getClaudeUsage.mockImplementation(async () => {
      stored = { ...stored, lastErrorAt: at(MIN) };
      return claudeUsage();
    });

    const { recoverClaudeRateLimitLocks } = await import("@/sse/services/claudeQuotaRecovery.js");
    await expect(recoverClaudeRateLimitLocks("claude", "claude-sonnet-5-5")).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("does not probe API-key connections or non-429 errors", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      lockedClaude({ id: "claude-apikey", authType: "apikey" }),
      lockedClaude({ id: "claude-401", errorCode: 401 }),
    ]);

    const { recoverClaudeRateLimitLocks } = await import("@/sse/services/claudeQuotaRecovery.js");
    await expect(recoverClaudeRateLimitLocks("claude", "claude-sonnet-5-5")).resolves.toBe(false);
    expect(mocks.getClaudeUsage).not.toHaveBeenCalled();
  });

  it("fails open when the usage probe throws", async () => {
    const conn = lockedClaude();
    mocks.getProviderConnections.mockResolvedValue([conn]);
    mocks.getProviderConnectionById.mockResolvedValue(conn);
    mocks.getClaudeUsage.mockRejectedValue(new Error("network down"));

    const { recoverClaudeRateLimitLocks } = await import("@/sse/services/claudeQuotaRecovery.js");
    await expect(recoverClaudeRateLimitLocks("claude", "claude-sonnet-5-5")).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("ignores providers other than Claude", async () => {
    const { recoverClaudeRateLimitLocks } = await import("@/sse/services/claudeQuotaRecovery.js");
    await expect(recoverClaudeRateLimitLocks("codex", "claude-sonnet-5-5")).resolves.toBe(false);
    expect(mocks.getProviderConnections).not.toHaveBeenCalled();
  });

  it("probes at most once per connection per 5 minutes", async () => {
    const base = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(base);
    const conn = lockedClaude({ lastErrorAt: new Date(base - 10 * MIN).toISOString() });
    mocks.getProviderConnections.mockResolvedValue([conn]);
    mocks.getProviderConnectionById.mockResolvedValue(conn);
    mocks.getClaudeUsage.mockResolvedValue(claudeUsage({
      quotas: { "session (5h)": { used: 100, remainingPercentage: 0 } },
    }));

    const { recoverClaudeRateLimitLocks } = await import("@/sse/services/claudeQuotaRecovery.js");
    await recoverClaudeRateLimitLocks("claude", "claude-sonnet-5-5");
    vi.setSystemTime(base + 4 * MIN);
    await recoverClaudeRateLimitLocks("claude", "claude-sonnet-5-5");
    expect(mocks.getClaudeUsage).toHaveBeenCalledTimes(1);

    vi.setSystemTime(base + 5 * MIN + 1_000);
    await recoverClaudeRateLimitLocks("claude", "claude-sonnet-5-5");
    expect(mocks.getClaudeUsage).toHaveBeenCalledTimes(2);
  });
});

describe("Codex probe throttle (d70dace4: 3 min)", () => {
  it("does not re-probe before 3 minutes, then probes again", async () => {
    const base = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(base);
    const conn = {
      id: "codex-1",
      provider: "codex",
      authType: "oauth",
      accessToken: "fake-access-token",
      isActive: true,
      testStatus: "unavailable",
      errorCode: 429,
      lastError: "rate limited",
      lastErrorAt: new Date(base - 10 * MIN).toISOString(),
      providerSpecificData: {},
      "modelLock_gpt-5.5": "2099-01-01T00:00:00.000Z",
    };
    mocks.getProviderConnections.mockResolvedValue([conn]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: true });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");
    await recoverCodexRateLimitLocks("codex", "gpt-5.5");
    // The pre-d70 throttle was 1 minute: at +2 min the old code probed again.
    vi.setSystemTime(base + 2 * MIN);
    await recoverCodexRateLimitLocks("codex", "gpt-5.5");
    expect(mocks.getCodexUsage).toHaveBeenCalledTimes(1);

    vi.setSystemTime(base + 3 * MIN + 1_000);
    await recoverCodexRateLimitLocks("codex", "gpt-5.5");
    expect(mocks.getCodexUsage).toHaveBeenCalledTimes(2);
  });
});

describe("markAccountUnavailable exact-reset policy", () => {
  // The transactional write recomputes the cooldown from the stored row; the
  // mock applies the callback the way the real updateProviderConnection does.
  function captureWrites(existing) {
    const writes = [];
    mocks.updateProviderConnection.mockImplementation(async (_id, update) => {
      writes.push(typeof update === "function" ? update(existing) : update);
      return writes[writes.length - 1];
    });
    return writes;
  }

  it("honours Claude's exact upstream reset instead of the generic 30 min cap", async () => {
    const resetMs = Date.now() + 5 * 24 * 60 * MIN;
    mocks.getProviderConnections.mockResolvedValue([{ id: "claude-1", provider: "claude", backoffLevel: 0 }]);
    const writes = captureWrites({ id: "claude-1", backoffLevel: 0 });

    const { markAccountUnavailable } = await import("@/sse/services/auth.js");
    const result = await markAccountUnavailable("claude-1", 429, "rate limited", "claude", "claude-sonnet-5-5", resetMs);

    const lockUntil = new Date(writes[0]["modelLock_claude-sonnet-5-5"]).getTime();
    expect(lockUntil).toBeGreaterThan(resetMs - MIN);
    expect(lockUntil).toBeLessThanOrEqual(resetMs + MIN);
    expect(result.cooldownMs).toBeGreaterThan(4 * 24 * 60 * MIN);
  });

  it("still caps other providers' exact resets at 30 minutes", async () => {
    const resetMs = Date.now() + 5 * 24 * 60 * MIN;
    mocks.getProviderConnections.mockResolvedValue([{ id: "codex-1", provider: "codex", backoffLevel: 0 }]);
    const writes = captureWrites({ id: "codex-1", backoffLevel: 0 });

    const { markAccountUnavailable } = await import("@/sse/services/auth.js");
    const result = await markAccountUnavailable("codex-1", 429, "rate limited", "codex", "gpt-5.5", resetMs);

    const lockUntil = new Date(writes[0]["modelLock_gpt-5.5"]).getTime();
    expect(lockUntil).toBeGreaterThan(Date.now());
    expect(lockUntil).toBeLessThanOrEqual(Date.now() + 31 * MIN);
    expect(result.cooldownMs).toBeLessThanOrEqual(30 * MIN);
  });
});
