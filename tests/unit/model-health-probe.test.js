// Task 5 — read-only per-account probe.
// Cores are mocked via vi.mock (one test flips to the real handleChatCore
// with a mocked transport). The probe must never touch account state:
// no markAccountUnavailable / clearAccountError / updateProviderConnection /
// breaker recordings; token refresh persists (rotating RT stays valid).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({
  mode: "mock",
  chatMock: vi.fn(),
  embedMock: vi.fn(),
  checkRefresh: vi.fn(),
  updateCreds: vi.fn(async () => {}),
  getProjectId: vi.fn(async () => null),
  acquireFn: vi.fn(),
  releaseFn: vi.fn(() => {}),
  listAccounts: vi.fn(),
  getModelInfoFn: vi.fn(),
  fetchMock: vi.fn(),
  markUnavailable: vi.fn(),
  clearError: vi.fn(),
  updateConn: vi.fn(async () => ({})),
  breakerSuccess: vi.fn(),
  breakerFailure: vi.fn(),
}));

vi.mock("../../open-sse/handlers/chatCore.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    handleChatCore: (...a) => (h.mode === "real" ? actual.handleChatCore(...a) : h.chatMock(...a)),
  };
});
vi.mock("../../open-sse/handlers/embeddingsCore.js", () => ({
  handleEmbeddingsCore: (...a) => h.embedMock(...a),
}));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...a) => h.fetchMock(...a),
}));
vi.mock("@/lib/modelSync/reactive.js", () => ({ triggerReactiveModelSync: vi.fn() }));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: h.getModelInfoFn,
  getComboModels: async () => null,
}));
vi.mock("@/sse/services/auth.js", () => ({
  listProbeAccounts: h.listAccounts,
  markAccountUnavailable: h.markUnavailable,
  clearAccountError: h.clearError,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: h.checkRefresh,
  updateProviderCredentials: h.updateCreds,
}));
vi.mock("open-sse/services/projectId.js", () => ({
  getProjectIdForConnection: h.getProjectId,
}));
vi.mock("open-sse/services/accountSemaphore.js", () => ({
  resolveAccountSemaphoreKey: ({ provider, connectionId }) =>
    connectionId ? `sem:${provider}:${connectionId}` : null,
  resolveAccountSemaphoreMaxConcurrency: (creds) => creds?.providerSpecificData?.maxConcurrency ?? 1,
  acquire: h.acquireFn,
  isSemaphoreCapacityError: (e) => e?.code === "SEM_CAPACITY",
}));
vi.mock("@/lib/localDb", () => ({
  updateProviderConnection: h.updateConn,
  getProviderConnections: async () => [],
  getSettings: async () => ({}),
  getProxyPools: async () => [],
  validateApiKey: async () => true,
}));
vi.mock("open-sse/utils/circuitBreaker.js", async (importOriginal) => ({
  ...(await importOriginal()),
  recordSuccess: h.breakerSuccess,
  recordFailure: h.breakerFailure,
}));

const { probeModelOnAccount, probeModelAllAccounts } = await import("@/lib/modelHealth/probe.js");
const { isProbeContext } = await import("../../open-sse/utils/probeContext.js");

const futureIso = () => new Date(Date.now() + 3600_000).toISOString();
const pastIso = () => new Date(Date.now() - 3600_000).toISOString();
const account = (over = {}) => ({
  connection: { id: "a1" },
  credentials: {
    accessToken: "AT1", refreshToken: "RT1", expiresAt: futureIso(),
    connectionId: "a1", providerSpecificData: {}, ...over,
  },
});
const chatOk = async () => ({
  success: true,
  response: new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }] }), {
    headers: { "content-type": "application/json" },
  }),
});
const modelInfo = { provider: "cline", model: "m1" };

beforeEach(() => {
  h.mode = "mock";
  h.chatMock.mockReset();
  h.embedMock.mockReset();
  h.checkRefresh.mockReset();
  h.checkRefresh.mockImplementation(async (_p, creds) => ({ ...creds }));
  h.updateCreds.mockClear();
  h.getProjectId.mockReset();
  h.getProjectId.mockResolvedValue(null);
  h.acquireFn.mockReset();
  h.acquireFn.mockImplementation(async () => h.releaseFn);
  h.releaseFn.mockClear();
  h.listAccounts.mockReset();
  h.getModelInfoFn.mockReset();
  h.getModelInfoFn.mockImplementation(async (str) => {
    const i = str.indexOf("/");
    return { provider: str.slice(0, i), model: str.slice(i + 1) };
  });
  h.fetchMock.mockReset();
  h.markUnavailable.mockClear();
  h.clearError.mockClear();
  h.updateConn.mockClear();
  h.breakerSuccess.mockClear();
  h.breakerFailure.mockClear();
  h.chatMock.mockImplementation(chatOk);
});
afterEach(() => { h.mode = "mock"; });

describe("probeModelOnAccount (llm)", () => {
  it("success → ok and no account-state writes anywhere", async () => {
    const r = await probeModelOnAccount({ providerId: "cline", modelId: "m1", kind: "llm", account: account(), modelInfo });
    expect(r).toMatchObject({ connectionId: "a1", ok: true });
    expect(h.markUnavailable).not.toHaveBeenCalled();
    expect(h.clearError).not.toHaveBeenCalled();
    expect(h.updateConn).not.toHaveBeenCalled();
    expect(h.breakerSuccess).not.toHaveBeenCalled();
    expect(h.breakerFailure).not.toHaveBeenCalled();
    expect(h.releaseFn).toHaveBeenCalledTimes(1);
  });

  it("rotating refresh: probe uses the new access token and persists the rotated RT (second probe reads it back)", async () => {
    const seenRefreshTokens = [];
    let seenChatAccessToken = null;
    h.checkRefresh.mockImplementation(async (_p, creds) => {
      seenRefreshTokens.push(creds.refreshToken);
      if (creds.refreshToken === "r1") {
        await h.updateCreds(creds.connectionId, { accessToken: "a2", refreshToken: "r2" });
        return { ...creds, accessToken: "a2", refreshToken: "r2", expiresAt: futureIso() };
      }
      return { ...creds };
    });
    h.chatMock.mockImplementation(async (args) => {
      seenChatAccessToken = args.credentials.accessToken;
      return chatOk();
    });
    const first = account({ accessToken: "a1", refreshToken: "r1", expiresAt: pastIso() });
    const r1 = await probeModelOnAccount({ providerId: "cline", modelId: "m1", kind: "llm", account: first, modelInfo });
    expect(r1.ok).toBe(true);
    expect(seenChatAccessToken).toBe("a2");
    expect(h.updateCreds).toHaveBeenCalledWith("a1", expect.objectContaining({ refreshToken: "r2" }));

    const second = account({ accessToken: "a2", refreshToken: "r2", expiresAt: futureIso() });
    await probeModelOnAccount({ providerId: "cline", modelId: "m1", kind: "llm", account: second, modelInfo });
    expect(seenRefreshTokens).toEqual(["r1", "r2"]);
  });

  it("refreshPersistFailed → refresh_failed, no upstream call", async () => {
    h.checkRefresh.mockImplementation(async (_p, creds) => ({ ...creds, refreshPersistFailed: true }));
    const r = await probeModelOnAccount({ providerId: "cline", modelId: "m1", kind: "llm", account: account(), modelInfo });
    expect(r).toMatchObject({ ok: false, category: "account", reasonCode: "refresh_failed" });
    expect(h.chatMock).not.toHaveBeenCalled();
  });

  it("semaphore capacity error → capacity, release called zero times", async () => {
    h.acquireFn.mockRejectedValue(Object.assign(new Error("full"), { code: "SEM_CAPACITY" }));
    const r = await probeModelOnAccount({ providerId: "cline", modelId: "m1", kind: "llm", account: account(), modelInfo });
    expect(r).toMatchObject({ ok: false, category: "account", reasonCode: "capacity" });
    expect(h.releaseFn).not.toHaveBeenCalled();
    expect(h.chatMock).not.toHaveBeenCalled();
  });

  it("release called exactly once on upstream failure and on core throw", async () => {
    h.chatMock.mockResolvedValue({ success: false, status: 404, error: "nope" });
    await probeModelOnAccount({ providerId: "cline", modelId: "m1", kind: "llm", account: account(), modelInfo });
    expect(h.releaseFn).toHaveBeenCalledTimes(1);

    h.releaseFn.mockClear();
    h.chatMock.mockRejectedValue(new Error("boom SECRET_RAW"));
    const r = await probeModelOnAccount({ providerId: "cline", modelId: "m1", kind: "llm", account: account(), modelInfo });
    expect(h.releaseFn).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("SECRET_RAW");
  });

  it("antigravity projectId discovery runs inside the probe context", async () => {
    let seenInside = null;
    h.getProjectId.mockImplementation(async () => { seenInside = isProbeContext(); return "proj-1"; });
    let seenProjectId = null;
    h.chatMock.mockImplementation(async (args) => { seenProjectId = args.credentials.projectId; return chatOk(); });
    const r = await probeModelOnAccount({
      providerId: "antigravity", modelId: "m1", kind: "llm",
      account: account({ projectId: undefined }), modelInfo: { provider: "antigravity", model: "m1" },
    });
    expect(r.ok).toBe(true);
    expect(seenInside).toBe(true);
    expect(seenProjectId).toBe("proj-1");
  });

  it("caller signal aborted mid-flight → transient/timeout", async () => {
    const controller = new AbortController();
    h.chatMock.mockImplementation(async () => {
      controller.abort();
      return { success: false, status: 502, error: "The operation was aborted" };
    });
    const r = await probeModelOnAccount({
      providerId: "cline", modelId: "m1", kind: "llm", account: account(), modelInfo,
      signal: controller.signal,
    });
    expect(r).toMatchObject({ ok: false, category: "transient", reasonCode: "timeout" });
  });

  it("returned objects never contain the raw upstream message", async () => {
    h.chatMock.mockResolvedValue({ success: false, status: 400, error: "raw SECRET_RAW_TEXT here" });
    const r = await probeModelOnAccount({ providerId: "cline", modelId: "m1", kind: "llm", account: account(), modelInfo });
    expect(JSON.stringify(r)).not.toContain("SECRET_RAW_TEXT");
  });
});

describe("probe preparation bounds (refresh + projectId discovery)", () => {
  it("hanging token refresh is bounded by the probe signal; underlying refresh still completes", async () => {
    let releaseRefresh;
    let refreshCompleted = false;
    h.checkRefresh.mockImplementation(async (_p, creds) => {
      await new Promise((r) => { releaseRefresh = r; });
      refreshCompleted = true;
      return { ...creds, accessToken: "AT2" };
    });
    // Safety release so a regression fails by assertion, not by test timeout.
    setTimeout(() => { try { releaseRefresh?.(); } catch { /* already released */ } }, 1500);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const started = Date.now();
    const out = await probeModelOnAccount({
      providerId: "cline", modelId: "m1", kind: "llm", account: account(), signal: ac.signal, modelInfo,
    });
    expect(Date.now() - started).toBeLessThan(1200);
    expect(out).toMatchObject({ ok: false, category: "account", reasonCode: "refresh_failed" });
    expect(h.chatMock).not.toHaveBeenCalled();
    // The refresh itself was NOT interrupted: releasing it lets the
    // pipeline finish (rotating-token persistence lives inside it).
    releaseRefresh();
    await new Promise((r) => setTimeout(r, 30));
    expect(refreshCompleted).toBe(true);
  });

  it("hanging projectId discovery is bounded by the probe signal", async () => {
    let releaseDiscovery;
    h.getProjectId.mockImplementation(async () => {
      await new Promise((r) => { releaseDiscovery = r; });
      return "proj-x";
    });
    setTimeout(() => { try { releaseDiscovery?.(); } catch { /* already released */ } }, 1500);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const started = Date.now();
    const out = await probeModelOnAccount({
      providerId: "antigravity", modelId: "m1", kind: "llm", account: account(),
      signal: ac.signal, modelInfo: { provider: "antigravity", model: "m1" },
    });
    expect(Date.now() - started).toBeLessThan(1200);
    // Discovery ate the whole probe budget → transient timeout, promptly.
    expect(out).toMatchObject({ ok: false, category: "transient", reasonCode: "timeout" });
    releaseDiscovery?.();
  });
});

describe("probeModelOnAccount (embedding)", () => {
  it("aborted caller signal is propagated to the core; result transient/timeout", async () => {
    const controller = new AbortController();
    let capturedSignal = null;
    h.embedMock.mockImplementation(async (args) => {
      capturedSignal = args.clientSignal;
      controller.abort();
      return { success: false, status: 502, error: "The operation was aborted" };
    });
    const r = await probeModelOnAccount({
      providerId: "openai", modelId: "emb-1", kind: "embedding",
      account: account(), modelInfo: { provider: "openai", model: "emb-1" },
      signal: controller.signal,
    });
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(r).toMatchObject({ ok: false, category: "transient", reasonCode: "timeout" });
  });

  it("embedding success requires data[0].embedding array", async () => {
    h.embedMock.mockResolvedValue({
      success: true,
      response: new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }), {
        headers: { "content-type": "application/json" },
      }),
    });
    const r = await probeModelOnAccount({
      providerId: "openai", modelId: "emb-1", kind: "embedding",
      account: account(), modelInfo: { provider: "openai", model: "emb-1" },
    });
    expect(r.ok).toBe(true);
  });
});

describe("probeModelAllAccounts", () => {
  it("kind image → untestable_kind, cores and listing never called", async () => {
    const r = await probeModelAllAccounts({ providerId: "cline", modelId: "img-1", kind: "image" });
    expect(r).toMatchObject({ verdict: "none", reasonCode: "untestable_kind" });
    expect(h.chatMock).not.toHaveBeenCalled();
    expect(h.embedMock).not.toHaveBeenCalled();
    expect(h.listAccounts).not.toHaveBeenCalled();
  });

  it("2 accounts: first 429, second model_not_found → verdict none (account veto)", async () => {
    h.listAccounts.mockResolvedValue({
      accounts: [
        { connection: { id: "a1" }, credentials: { accessToken: "AT", connectionId: "a1", expiresAt: futureIso(), providerSpecificData: {} } },
        { connection: { id: "a2" }, credentials: { accessToken: "AT", connectionId: "a2", expiresAt: futureIso(), providerSpecificData: {} } },
      ],
      vetoes: [],
      noAuth: false,
    });
    h.chatMock.mockImplementation(async (args) =>
      args.credentials.connectionId === "a1"
        ? { success: false, status: 429, error: "slow down" }
        : { success: false, status: 404, error: "missing" });
    const r = await probeModelAllAccounts({ providerId: "cline", modelId: "m1", kind: "llm" });
    expect(r.verdict).toBe("none");
    expect(r.vetoedBy).toBe("account");
  });

  it("beforeAccount runs before every account; false stops the model with leaseLost and no verdict", async () => {
    h.listAccounts.mockResolvedValue({
      accounts: [
        { connection: { id: "a1" }, credentials: { accessToken: "AT", connectionId: "a1", expiresAt: futureIso(), providerSpecificData: {} } },
        { connection: { id: "a2" }, credentials: { accessToken: "AT", connectionId: "a2", expiresAt: futureIso(), providerSpecificData: {} } },
        { connection: { id: "a3" }, credentials: { accessToken: "AT", connectionId: "a3", expiresAt: futureIso(), providerSpecificData: {} } },
      ],
      vetoes: [],
      noAuth: false,
    });
    h.chatMock.mockImplementation(async () => ({ success: false, status: 404, error: "missing" }));
    let renewals = 0;
    const r = await probeModelAllAccounts({
      providerId: "cline", modelId: "m1", kind: "llm",
      beforeAccount: async () => { renewals += 1; return renewals < 2; },
    });
    expect(renewals).toBe(2);
    expect(h.chatMock).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ verdict: "none", reasonCode: "lease_lost", leaseLost: true });
  });

  it("provider mismatch from getModelInfo → none/unknown, listing not called", async () => {
    h.getModelInfoFn.mockResolvedValue({ provider: "openai", model: "m1" });
    const r = await probeModelAllAccounts({ providerId: "cline", modelId: "m1", kind: "llm" });
    expect(r).toMatchObject({ verdict: "none", reasonCode: "unknown" });
    expect(h.listAccounts).not.toHaveBeenCalled();
  });

  it("real handleChatCore + mocked transport: 404 structured on non-allowlisted → review, exactly one fetch", async () => {
    h.mode = "real";
    h.fetchMock.mockImplementation(async () => new Response(
      JSON.stringify({ error: { code: "model_not_found", message: "The model m1 does not exist" } }),
      { status: 404, headers: { "content-type": "application/json" } },
    ));
    h.listAccounts.mockResolvedValue({
      accounts: [{ connection: { id: "a1" }, credentials: { accessToken: "AT", connectionId: "a1", expiresAt: futureIso(), providerSpecificData: {} } }],
      vetoes: [],
      noAuth: false,
    });
    const r = await probeModelAllAccounts({ providerId: "cline", modelId: "m1", kind: "llm" });
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    expect(r.verdict).toBe("review");
    expect(JSON.stringify(r)).not.toContain("does not exist");
  });
});
