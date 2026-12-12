// A usage read that shows quota available again must unlock a 429-limited
// account, and a consumed Claude reset grant must clear the local model
// locks. Adapted from upstream d70dace4 (`usage-release-rate-limit.test.js`):
// upstream exercises `releaseRateLimitFromUsage` in src/sse/services/auth.js;
// in this fork the helper lives in src/lib/rateLimitRelease.js (see that
// file's header) and the background Claude/Codex probes stay src/sse work.
//
// Route-level cases mock every upstream call — no real services are touched.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  getUsageForProvider: vi.fn(),
  consumeClaudeResetGrant: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  getExecutor: vi.fn(() => ({
    needsRefresh: () => false,
    refreshCredentials: async () => null,
  })),
}));

vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.getProviderConnectionById,
  updateProviderConnection: mocks.updateProviderConnection,
}));
vi.mock("open-sse/services/usage.js", () => ({
  getUsageForProvider: mocks.getUsageForProvider,
  consumeClaudeResetGrant: mocks.consumeClaudeResetGrant,
}));
vi.mock("open-sse/services/tokenRefresh.js", () => ({ isUnrecoverableRefreshError: () => false }));
vi.mock("open-sse/executors/index.js", () => ({ getExecutor: mocks.getExecutor }));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
}));

const { releaseRateLimitFromUsage, isClaudeUsageAvailable } = await import("@/lib/rateLimitRelease.js");
const { GET } = await import("../../src/app/api/usage/[connectionId]/route.js");
const { POST: claudeResetPOST } = await import("../../src/app/api/usage/[connectionId]/claude-reset/route.js");

const MIN = 60_000;
const at = (ms) => new Date(Date.now() + ms).toISOString();
const READ_STARTED = Date.now();
const CLEARED_STATUS = { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 };

const limited = (extra = {}) => ({
  id: "acc-1",
  provider: "glm",
  testStatus: "unavailable",
  errorCode: 429,
  lastError: "rate limited",
  lastErrorAt: at(-10 * MIN),
  backoffLevel: 3,
  "modelLock_glm-5": at(2 * 24 * 60 * MIN),
  ...extra,
});
const percentQuota = (remainingPercentage) => ({ quotas: { weekly: { remainingPercentage, resetAt: at(MIN), unlimited: false } } });
const claudeUsage = (fable) => ({
  plan: "Claude Code",
  quotas: {
    "session (5h)": { used: 10, remainingPercentage: 90 },
    "weekly (7d)": { used: 20, remainingPercentage: 80 },
    "weekly fable (7d)": { used: fable, remainingPercentage: 100 - fable },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "info").mockImplementation(() => {});
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.updateProviderConnection.mockResolvedValue(undefined);
});

describe("releaseRateLimitFromUsage", () => {
  it("unlocks a 429 account when usage shows quota left", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(limited());
    expect(await releaseRateLimitFromUsage("acc-1", percentQuota(40), READ_STARTED)).toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("acc-1", { "modelLock_glm-5": null, ...CLEARED_STATUS });
  });

  it("reads used/total windows too", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(limited());
    const usage = { quotas: { monthly: { used: 50, total: 100 }, extra: { used: 0, total: 0, unlimited: true } } };
    expect(await releaseRateLimitFromUsage("acc-1", usage, READ_STARTED)).toBe(true);
  });

  it.each([
    ["a window is exhausted", limited(), percentQuota(0)],
    ["usage is a soft failure", limited(), { message: "Usage API unavailable" }],
    ["usage has no measured window", limited(), { quotas: { x: { unlimited: true } } }],
    ["the error is not a 429", limited({ errorCode: 401 }), percentQuota(40)],
    ["a new 429 landed during the read", limited({ lastErrorAt: at(MIN) }), percentQuota(40)],
  ])("keeps the lock when %s", async (_, conn, usage) => {
    mocks.getProviderConnectionById.mockResolvedValue(conn);
    expect(await releaseRateLimitFromUsage("acc-1", usage, READ_STARTED)).toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("clears a stale 429 status whose lock already expired", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(limited({ "modelLock_glm-5": at(-MIN) }));
    expect(await releaseRateLimitFromUsage("acc-1", percentQuota(40), READ_STARTED)).toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("acc-1", { "modelLock_glm-5": null, ...CLEARED_STATUS });
  });

  it("uses limitReached for Codex", async () => {
    const codex = limited({ provider: "codex", "modelLock_gpt-5.5": at(MIN), "modelLock_glm-5": undefined });
    mocks.getProviderConnectionById.mockResolvedValue(codex);
    // review window exhausted, normal limit free
    const usage = { limitReached: false, quotas: { review_weekly: { used: 100, total: 100 } } };
    expect(await releaseRateLimitFromUsage("acc-1", usage, READ_STARTED)).toBe(true);
    mocks.updateProviderConnection.mockClear();
    expect(await releaseRateLimitFromUsage("acc-1", { ...usage, limitReached: true }, READ_STARTED)).toBe(false);
  });

  it("releases only the Claude model locks whose windows have capacity", async () => {
    const claude = limited({
      provider: "claude",
      "modelLock_glm-5": undefined,
      "modelLock_claude-sonnet-5-5": at(MIN),
      "modelLock_claude-fable-5-2": at(MIN),
    });
    mocks.getProviderConnectionById.mockResolvedValue(claude);
    expect(await releaseRateLimitFromUsage("acc-1", claudeUsage(100), READ_STARTED)).toBe(true);
    // Fable weekly still exhausted: its lock and the error status stay
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("acc-1", { "modelLock_claude-sonnet-5-5": null });
  });

  it("isClaudeUsageAvailable is fail-closed on non-Claude/missing payloads", () => {
    expect(isClaudeUsageAvailable(null, "claude-sonnet-5-5")).toBe(false);
    expect(isClaudeUsageAvailable({ plan: "Other", quotas: {} }, null)).toBe(false);
    expect(isClaudeUsageAvailable(claudeUsage(0), "claude-sonnet-5-5")).toBe(true);
    expect(isClaudeUsageAvailable(claudeUsage(100), null)).toBe(false);
  });
});

describe("GET /api/usage/[connectionId] 429 release wiring", () => {
  const glmConn = (extra = {}) => ({
    id: "acc-9",
    provider: "glm",
    authType: "apikey",
    updatedAt: "2026-12-03T00:00:00Z",
    errorCode: 429,
    lastError: "rate limited",
    lastErrorAt: at(-10 * MIN),
    "modelLock_glm-5": at(2 * 24 * 60 * MIN),
    providerSpecificData: {},
    ...extra,
  });
  const callGet = () => GET({ url: "http://localhost/api/usage/acc-9" }, { params: { connectionId: "acc-9" } });

  it("forces a fresh usage read for a 429 account and releases the lock when quota is back", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(glmConn());
    mocks.getUsageForProvider.mockResolvedValue(percentQuota(40));

    const res = await callGet();
    expect(res.status).toBe(200);
    expect(mocks.getUsageForProvider.mock.calls[0][2]).toEqual(expect.objectContaining({ force: true }));
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("acc-9", {
      "modelLock_glm-5": null,
      ...CLEARED_STATUS,
    });
  });

  it("keeps the lock when the fresh read still shows no capacity", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(glmConn());
    mocks.getUsageForProvider.mockResolvedValue(percentQuota(0));

    const res = await callGet();
    expect(res.status).toBe(200);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("keeps the lock when a new 429 landed during the read", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(glmConn({ lastErrorAt: at(MIN) }));
    mocks.getUsageForProvider.mockResolvedValue(percentQuota(40));

    const res = await callGet();
    expect(res.status).toBe(200);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });
});

describe("POST /api/usage/[connectionId]/claude-reset lock clearing", () => {
  const claudeConn = () => ({
    id: "claude-1",
    provider: "claude",
    authType: "oauth",
    accessToken: "fake-access-token",
    "modelLock_claude-sonnet-5-5": at(60 * MIN),
    providerSpecificData: {},
  });
  const callPost = () =>
    claudeResetPOST(
      { json: async () => ({ grantId: "grant-1" }) },
      { params: { connectionId: "claude-1" } },
    );

  it("clears local model locks after a successful reset grant", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(claudeConn());
    mocks.consumeClaudeResetGrant.mockResolvedValue({ ok: true });

    const res = await callPost();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("claude-1", {
      testStatus: "active",
      "modelLock_claude-sonnet-5-5": null,
    });
  });

  it("does not touch locks when the reset grant is not applied", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(claudeConn());
    mocks.consumeClaudeResetGrant.mockResolvedValue({ ok: false, status: 409, reason: "no_grant" });

    const res = await callPost();
    expect(res.status).toBe(409);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("still returns success when clearing the local locks fails", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(claudeConn());
    mocks.consumeClaudeResetGrant.mockResolvedValue({ ok: true });
    mocks.updateProviderConnection.mockRejectedValue(new Error("db unavailable"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const res = await callPost();
      expect(res.status).toBe(200);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("[Claude Reset] failed to clear local locks"));
    } finally {
      warn.mockRestore();
    }
  });
});
