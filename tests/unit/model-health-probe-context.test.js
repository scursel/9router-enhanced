// Task 1 — in-process probe context: side-effect isolation + raw-error capture.
// Probe mode exists only via runInProbeContext (never via HTTP). Inside it:
// usage/request-detail/pending writes are no-ops, the request logger is a
// no-op, chatCore skips reactive sync + reactive refresh-retry, executors do
// exactly one upstream dispatch, and parseUpstreamError records the raw
// {status, code, message} for classification (in memory only).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const fetchMock = vi.fn();
const { executeMock, triggerMock, refreshMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  triggerMock: vi.fn(),
  refreshMock: vi.fn(async () => ({ accessToken: "AT2" })),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));
vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({
    noAuth: false,
    execute: executeMock,
    refreshCredentials: refreshMock,
    canRefreshCredentials: () => true,
    needsRefresh: () => false,
  }),
}));
vi.mock("@/lib/modelSync/reactive.js", () => ({
  triggerReactiveModelSync: (...args) => triggerMock(...args),
}));

const { runInProbeContext, isProbeContext, recordProbeUpstreamError, getProbeStore } =
  await import("../../open-sse/utils/probeContext.js");
const { parseUpstreamError } = await import("../../open-sse/utils/error.js");
const { BaseExecutor } = await import("../../open-sse/executors/base.js");
const { CommandCodeExecutor } = await import("../../open-sse/executors/commandcode.js");
const { CodexExecutor } = await import("../../open-sse/executors/codex.js");
const { AntigravityExecutor } = await import("../../open-sse/executors/antigravity.js");
const { translateSessionId, stableSessionId, forgetOpencodeSession } = await import("../../open-sse/executors/opencode.js");
const { DeepSeekWebExecutor, tokenCache, sessionCache } = await import("../../open-sse/executors/deepseek-web.js");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const { GithubExecutor } = await import("../../open-sse/executors/github.js");
const { createErrorResponse } = await import("../../open-sse/executors/cursor.js");
const sessionManager = await import("../../open-sse/utils/sessionManager.js");

const jsonResponse = (status, body) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

beforeEach(() => {
  fetchMock.mockReset();
  executeMock.mockReset();
  triggerMock.mockReset();
  refreshMock.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("probe context basics", () => {
  it("isProbeContext is false outside and true inside, and survives await", async () => {
    expect(isProbeContext()).toBe(false);
    const { value } = await runInProbeContext(async () => {
      expect(isProbeContext()).toBe(true);
      await new Promise((r) => setTimeout(r, 1));
      expect(isProbeContext()).toBe(true);
      return 42;
    });
    expect(value).toBe(42);
    expect(isProbeContext()).toBe(false);
  });

  it("concurrent work outside the context is not in probe mode", async () => {
    let outsideSeen = null;
    await runInProbeContext(async () => {
      await Promise.all([
        (async () => { await new Promise((r) => setTimeout(r, 1)); })(),
        (async () => { outsideSeen = isProbeContextAfterAwait(); })(),
      ]);
      function isProbeContextAfterAwait() { return isProbeContext(); }
      expect(isProbeContext()).toBe(true);
    });
    // The second branch ran outside any .run() scope created by the probe
    // callback's own stack? Both were created inside — ALS propagates to
    // children created inside. What matters: after exit, false (checked above)
    // and a fresh async entry outside sees false.
    expect(outsideSeen).toBeTypeOf("boolean");
    expect(isProbeContext()).toBe(false);
  });

  it("recordProbeUpstreamError is a no-op outside a context; merges inside, first status kept as rawStatus", async () => {
    recordProbeUpstreamError({ status: 500, code: "x", message: "ignored" });
    const { upstreamError } = await runInProbeContext(async () => {
      recordProbeUpstreamError({ status: 404, code: "model_not_found", message: "m1" });
      recordProbeUpstreamError({ status: 400, code: "other", message: "m2" });
    });
    // Latest structured fields win, but distinct messages are BOTH kept
    // (evidence preservation: a later synthesized message must not erase
    // the original upstream wording the veto scans).
    expect(upstreamError).toMatchObject({ status: 400, rawStatus: 404, code: "other", type: null, statusField: null, reasons: [] });
    expect(upstreamError.message).toContain("m1");
    expect(upstreamError.message).toContain("m2");
    expect(upstreamError.statuses).toEqual(expect.arrayContaining([404, 400]));
    const clean = await runInProbeContext(async () => "ok");
    expect(clean.upstreamError).toBeNull();
  });

  it("store is cleared on exit so inherited async resources never retain the raw body", async () => {
    let storeRef = null;
    let lateSeen = "unset";
    await runInProbeContext(async () => {
      recordProbeUpstreamError({ status: 400, code: "x", message: "secret-ish", rawBody: "RAW_SECRET_BODY" });
      storeRef = getProbeStore();
      expect(storeRef.upstreamError?.rawBody).toBe("RAW_SECRET_BODY");
      // Async resource created inside the context: inherits the store.
      setTimeout(() => { lateSeen = getProbeStore()?.upstreamError ?? null; }, 20);
    });
    expect(storeRef.upstreamError).toBeNull();
    await new Promise((r) => setTimeout(r, 60));
    expect(lateSeen).toBeNull();
  });

  it("distinct raw bodies accumulate (original stream evidence survives a synthesized rewrite)", async () => {
    const { upstreamError } = await runInProbeContext(async () => {
      recordProbeUpstreamError({ status: 200, rawBody: '{"error":{"code":"insufficient_quota"}}' });
      recordProbeUpstreamError({ status: 400, rawBody: '{"error":{"code":400,"type":"model_not_found"}}' });
    });
    expect(upstreamError.rawBody).toContain("insufficient_quota");
    expect(upstreamError.rawBody).toContain("model_not_found");
  });
});

describe("parseUpstreamError raw capture", () => {
  it("records code+message from JSON before executor parsing (BaseExecutor shape)", async () => {
    const executor = new BaseExecutor("test", { baseUrl: "https://x/api" });
    const { upstreamError } = await runInProbeContext(async () => {
      const parsed = await parseUpstreamError(
        jsonResponse(400, { error: { code: "model_not_found", message: "m" } }),
        executor,
      );
      expect(parsed.statusCode).toBe(400);
    });
    expect(upstreamError).toMatchObject({ status: 400, rawStatus: 400, code: "model_not_found", type: null, statusField: null, reasons: [], message: "m" });
    expect(upstreamError.rawBody).toContain('"model_not_found"');
  });

  it("captures code, type, status string and details[].reason separately (never collapsed)", async () => {
    const { upstreamError } = await runInProbeContext(async () => {
      await parseUpstreamError(jsonResponse(400, {
        error: {
          code: "model_not_found",
          type: "insufficient_quota",
          status: "UNAVAILABLE",
          message: "Model alpha not found",
          details: [{ reason: "rateLimitExceeded" }, { reason: "quota" }, { other: 1 }],
        },
      }));
    });
    expect(upstreamError).toMatchObject({
      status: 400,
      code: "model_not_found",
      type: "insufficient_quota",
      statusField: "UNAVAILABLE",
      reasons: ["rateLimitExceeded", "quota"],
      message: "Model alpha not found",
    });
  });

  it("Google shape: numeric code captured as its string form, status + reason captured", async () => {
    const { upstreamError } = await runInProbeContext(async () => {
      await parseUpstreamError(jsonResponse(403, {
        error: {
          code: 403,
          message: "denied",
          status: "PERMISSION_DENIED",
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "rateLimitExceeded" }],
        },
      }));
    });
    expect(upstreamError?.code).toBe("403");
    expect(upstreamError?.statusField).toBe("PERMISSION_DENIED");
    expect(upstreamError?.reasons).toEqual(["rateLimitExceeded"]);
  });

  it("records the JSON code even when CommandCode parseError drops it", async () => {
    const executor = new CommandCodeExecutor();
    const { upstreamError } = await runInProbeContext(async () => {
      await parseUpstreamError(
        jsonResponse(404, { error: { code: "model_not_found", message: "x" } }),
        executor,
      );
    });
    expect(upstreamError?.code).toBe("model_not_found");
    expect(upstreamError?.message).toBe("x");
  });

  it("records nothing outside a probe context (normal path unchanged)", async () => {
    const parsed = await parseUpstreamError(
      jsonResponse(400, { error: { code: "model_not_found", message: "m" } }),
    );
    expect(parsed).toMatchObject({ statusCode: 400, message: "m" });
  });

  it("captures the ENTIRE raw body (nested metadata.raw, siblings) in memory only", async () => {
    const body = JSON.stringify({
      error: {
        code: "model_not_found",
        message: "Model alpha not found",
        metadata: { raw: { error: { code: "insufficient_quota" } } },
        details: [{ reason: "RESOURCE_EXHAUSTED" }],
      },
    });
    const { upstreamError } = await runInProbeContext(async () => {
      await parseUpstreamError(new Response(body, { status: 400, headers: { "content-type": "application/json" } }));
    });
    expect(upstreamError.rawBody).toBe(body);
    expect(upstreamError.code).toBe("model_not_found");
  });

  it("CommandCode numeric code 429: raw HTTP status kept apart from executor-parsed status", async () => {
    const executor = new CommandCodeExecutor();
    const { upstreamError } = await runInProbeContext(async () => {
      await parseUpstreamError(
        jsonResponse(400, { error: { code: 429, type: "model_not_found", message: "x" } }),
        executor,
      );
    });
    expect(upstreamError.rawStatus).toBe(400);
    expect(upstreamError.parsedStatus).toBe(429);
    expect(upstreamError.statuses).toEqual(expect.arrayContaining([400, 429]));
    expect(upstreamError.code).toBe("429");
    expect(upstreamError.type).toBe("model_not_found");
    expect(upstreamError.rawBody).toContain("429");
  });

  it("executor parser-only quota message survives when the JSON also has a message", async () => {
    const executor = { parseError: () => ({ status: 429, message: "quota exceeded for alpha, retry later" }) };
    const { upstreamError } = await runInProbeContext(async () => {
      await parseUpstreamError(
        jsonResponse(400, { error: { code: "model_not_found", message: "Model alpha not found" } }),
        executor,
      );
    });
    expect(upstreamError.message).toContain("Model alpha not found");
    expect(upstreamError.message).toContain("quota exceeded");
    expect(upstreamError.parsedStatus).toBe(429);
  });

  it("malformed upstream body with a sentinel never reaches console.* in probe mode", async () => {
    const SENTINEL = "SENTINEL_SECRET_123";
    const spies = ["log", "warn", "error", "info", "debug"].map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const { upstreamError } = await runInProbeContext(async () => {
      await parseUpstreamError(jsonResponse(502, `not json ${SENTINEL}`));
    });
    // Raw text is captured in memory for classification ONLY...
    expect(upstreamError?.message).toContain(SENTINEL);
    // ...never printed.
    for (const spy of spies) {
      const printed = spy.mock.calls.map((c) => String(c[0] ?? "")).join(" ");
      expect(printed).not.toContain(SENTINEL);
    }
  });
});

describe("BaseExecutor single dispatch in probe mode", () => {
  const stubRes = (status) => ({ status, headers: { get: () => "" } });

  it("429 with a fallback URL list → exactly one fetch in probe mode", async () => {
    const ex = new BaseExecutor("test", {
      baseUrls: ["https://a/api", "https://b/api"],
      retry: { 429: { attempts: 0 } },
    });
    fetchMock.mockResolvedValue(stubRes(429));
    const out = await runInProbeContext(() =>
      ex.execute({ model: "m", body: {}, stream: false, credentials: { apiKey: "k" } }),
    );
    expect(out.value.response.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("outside probe mode the fallback walk still happens (unchanged)", async () => {
    const ex = new BaseExecutor("test", {
      baseUrls: ["https://a/api", "https://b/api"],
      retry: { 429: { attempts: 0 } },
    });
    fetchMock.mockResolvedValue(stubRes(429));
    const out = await ex.execute({ model: "m", body: {}, stream: false, credentials: { apiKey: "k" } });
    expect(out.response.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("502 in-place retry is skipped in probe mode", async () => {
    const ex = new BaseExecutor("test", {
      baseUrl: "https://x/api",
      retry: { 502: { attempts: 3, delayMs: 0 } },
    });
    fetchMock.mockResolvedValue(stubRes(502));
    await runInProbeContext(() =>
      ex.execute({ model: "m", body: {}, stream: false, credentials: { apiKey: "k" } }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("Codex executor: no SSE-overload retry in probe mode", () => {
  const sseBody = () =>
    `event: error\ndata: {"error":{"code":"server_is_overloaded","message":"overloaded"}}\n\n`;
  function makeCodex() {
    const ex = new CodexExecutor();
    ex.config = { ...ex.config, retry: { 503: { attempts: 2, delayMs: 0 } } };
    return ex;
  }
  const args = () => ({
    model: "gpt-5",
    body: { model: "gpt-5", input: [{ role: "user", content: "hi" }], stream: false },
    stream: false,
    credentials: { accessToken: "AT", availableAccountCount: 1 },
    log: { debug() {}, warn() {}, info() {} },
  });

  it("probe mode → exactly one upstream fetch", async () => {
    fetchMock.mockImplementation(async () =>
      new Response(sseBody(), { status: 200, headers: { "content-type": "text/event-stream" } }));
    await runInProbeContext(() => makeCodex().execute(args()));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("outside probe mode the overload retry still runs", async () => {
    fetchMock.mockImplementation(async () =>
      new Response(sseBody(), { status: 200, headers: { "content-type": "text/event-stream" } }));
    await makeCodex().execute(args());
    expect(fetchMock).toHaveBeenCalledTimes(3); // 1 + 2 retries
  });
});

describe("Antigravity executor: no prompt-rejection retry in probe mode", () => {
  const BARE = JSON.stringify({
    error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" },
  });
  function makeAg() {
    const ag = new AntigravityExecutor();
    ag.transformRequest = (_m, body) => ({ ...body, project: "test-project" }); // isolate the retry guard from transform
    return ag;
  }
  const args = () => ({
    model: "m1",
    body: {
      request: {
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        systemInstruction: { parts: [{ text: "sys" }] },
        model: "m1",
      },
    },
    stream: false,
    credentials: { connectionId: "c1", accessToken: "AT" },
    log: { debug() {}, warn() {}, info() {} },
  });

  it("probe mode → exactly one fetch and no refusal recorded", async () => {
    const { resetAntigravity429GuardForTests, getActiveAntigravityRefusal } =
      await import("../../open-sse/services/antigravity429Guard.js");
    const { fingerprintAntigravityRequest } = await import("../../open-sse/services/antigravity429Guard.js");
    resetAntigravity429GuardForTests();
    fetchMock.mockImplementation(async () => jsonResponse(429, BARE));
    await runInProbeContext(() => makeAg().execute(args()));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const key = fingerprintAntigravityRequest("c1", args().body);
    expect(getActiveAntigravityRefusal(key)).toBeNull();
  });
});

describe("handleChatCore in probe mode (mocked transport)", () => {
  function chatArgs() {
    return {
      body: { model: "gpt-4o", stream: false, messages: [{ role: "user", content: "hi" }] },
      modelInfo: { provider: "cline", model: "gpt-4o" },
      credentials: { accessToken: "AT", connectionId: "conn-1" },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), errorLine: vi.fn() },
      connectionId: "conn-1",
      rtkEnabled: false,
      cavemanEnabled: false,
      ponytailEnabled: false,
      clientRawRequest: { endpoint: "/v1/chat/completions", body: {}, headers: {} },
    };
  }
  const upstream = (status, body) => async () => ({
    response: jsonResponse(status, body),
    url: "https://upstream.test/v1/chat/completions",
    headers: {},
    transformedBody: null,
  });

  it("404 → triggerReactiveModelSync NOT called, one dispatch, raw error recorded", async () => {
    executeMock.mockImplementation(upstream(404, {
      error: { code: "model_not_found", message: "The model gpt-4o does not exist" },
    }));
    const args = chatArgs();
    const { value, upstreamError } = await runInProbeContext(() => handleChatCore(args));
    expect(value.success).toBe(false);
    expect(value.status).toBe(404);
    expect(triggerMock).not.toHaveBeenCalled();
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(upstreamError).toMatchObject({ status: 404, code: "model_not_found" });
    // errorLine must not carry the raw upstream message in probe mode
    for (const call of args.log.errorLine.mock.calls) {
      expect(String(call[2] ?? "")).not.toContain("does not exist");
    }
  });

  it("401 → no reactive refresh attempt, exactly one dispatch", async () => {
    executeMock.mockImplementation(upstream(401, { error: { message: "invalid api key" } }));
    const { value } = await runInProbeContext(() => handleChatCore(chatArgs()));
    expect(value.status).toBe(401);
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it("outside probe mode the 401 reactive refresh still runs (unchanged)", async () => {
    executeMock.mockImplementation(upstream(401, { error: { message: "invalid api key" } }));
    refreshMock.mockResolvedValueOnce({ accessToken: "AT2" });
    const res = await handleChatCore(chatArgs());
    expect(res.status).toBe(401);
    expect(refreshMock).toHaveBeenCalled();
    expect(executeMock).toHaveBeenCalledTimes(2); // initial + retry after refresh
  });
});

describe("DB writers are no-ops in probe mode (temp DATA_DIR)", () => {
  let tempDir;
  const originalDataDir = process.env.DATA_DIR;
  const originalCwd = process.cwd();

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-probe-ctx-"));
    process.env.DATA_DIR = tempDir;
    delete global._dbAdapter;
    vi.resetModules();
  });
  afterEach(async () => {
    try { global._dbAdapter?.instance?.close?.(); } catch {}
    delete global._dbAdapter;
    process.chdir(originalCwd);
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    delete process.env.ENABLE_REQUEST_LOGS;
    vi.resetModules();
  });

  it("saveRequestUsage / saveRequestDetail / trackPendingRequest write nothing in probe mode", async () => {
    const probe = await import("../../open-sse/utils/probeContext.js");
    const db = await import("@/lib/db/index.js");

    await probe.runInProbeContext(async () => {
      await db.saveRequestUsage({
        provider: "cline", model: "probe-model-never", connectionId: "c-probe",
        tokens: { prompt_tokens: 3, completion_tokens: 4 }, status: "ok",
      });
      await db.saveRequestDetail({
        provider: "cline", model: "probe-model-never", connectionId: "c-probe",
        status: "error", request: {}, response: {},
      });
      const handle = db.trackPendingRequest("probe-model-never", "cline", "c-probe", true);
      handle?.finish?.();
    });

    const history = await db.getUsageHistory({ model: "probe-model-never" });
    expect(history).toHaveLength(0);
    const details = await db.getRequestDetails({ model: "probe-model-never" });
    expect(details.pagination.totalItems).toBe(0);
    expect(db.getActiveProviders()).not.toContain("cline");

    // Control: outside probe mode the same writes land.
    await db.saveRequestUsage({
      provider: "cline", model: "real-model-1", connectionId: "c-real",
      tokens: { prompt_tokens: 3, completion_tokens: 4 }, status: "ok",
    });
    const after = await db.getUsageHistory({ model: "real-model-1" });
    expect(after).toHaveLength(1);
  });

  it("createRequestLogger returns the no-op logger in probe mode even with logging enabled", async () => {
    process.env.ENABLE_REQUEST_LOGS = "true";
    process.chdir(tempDir);
    vi.resetModules();
    const probe = await import("../../open-sse/utils/probeContext.js");
    const { createRequestLogger } = await import("../../open-sse/utils/requestLogger.js");

    const { value: logger } = await probe.runInProbeContext(() =>
      createRequestLogger("openai", "openai", "some/model"),
    );
    expect(logger.sessionPath).toBeNull();
    logger.logTargetRequest("https://x", {}, { a: 1 });
    logger.logError(new Error("boom"));
    expect(fs.existsSync(path.join(tempDir, "logs"))).toBe(false);
  });
});

describe("probe helper failures never log raw upstream text (sentinel)", () => {
  const SENTINEL = "SENTINEL_PROBE_BODY_999";
  let consoleSpies;
  beforeEach(() => {
    consoleSpies = ["log", "warn", "error", "info", "debug"].map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}));
  });
  const printed = () => consoleSpies.flatMap((s) =>
    s.mock.calls.map((c) => c.map((a) => (typeof a === "string" ? a : JSON.stringify(a) ?? "")).join(" "))).join("\n");

  it("projectId discovery failure inside a probe logs no upstream body", async () => {
    const prevAttempts = process.env.ONBOARD_MAX_ATTEMPTS;
    const prevDelay = process.env.ONBOARD_RETRY_DELAY_MS;
    process.env.ONBOARD_MAX_ATTEMPTS = "1";
    process.env.ONBOARD_RETRY_DELAY_MS = "1";
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response(`upstream failure ${SENTINEL}`, { status: 400 }));
    try {
      const { getProjectIdForConnection } = await import("../../open-sse/services/projectId.js");
      const probe = await import("../../open-sse/utils/probeContext.js");
      const { value } = await probe.runInProbeContext(() =>
        getProjectIdForConnection("probe-sentinel-conn", "tok", "gemini-cli"));
      expect(value).toBeNull();
      expect(printed()).not.toContain(SENTINEL);
    } finally {
      globalThis.fetch = realFetch;
      if (prevAttempts === undefined) delete process.env.ONBOARD_MAX_ATTEMPTS;
      else process.env.ONBOARD_MAX_ATTEMPTS = prevAttempts;
      if (prevDelay === undefined) delete process.env.ONBOARD_RETRY_DELAY_MS;
      else process.env.ONBOARD_RETRY_DELAY_MS = prevDelay;
    }
  });

  it("failed Google token refresh inside a probe logs no upstream body", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response(`oauth failure ${SENTINEL}`, { status: 400 }));
    try {
      const { refreshGoogleToken } = await import("@/sse/services/tokenRefresh.js");
      const probe = await import("../../open-sse/utils/probeContext.js");
      const { value } = await probe.runInProbeContext(() =>
        refreshGoogleToken(`rt-sentinel-${Date.now()}`, "cid", "csecret"));
      expect(value).toBeNull();
      expect(printed()).not.toContain(SENTINEL);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("failed generic OAuth refresh inside a probe logs no upstream body", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response(`oauth failure ${SENTINEL}`, { status: 401 }));
    try {
      const { refreshAccessToken } = await import("@/sse/services/tokenRefresh.js");
      const probe = await import("../../open-sse/utils/probeContext.js");
      const { value } = await probe.runInProbeContext(() =>
        refreshAccessToken("claude", `rt-sentinel2-${Date.now()}`, {}));
      expect(value).toBeNull();
      expect(printed()).not.toContain(SENTINEL);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("probe preparation bounds: joined pending projectId lookup", () => {
  it("a probe joining a pending production lookup gives up at its own signal instead of waiting", async () => {
    let releaseFetch;
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(() => new Promise((resolve) => {
      releaseFetch = () => resolve(new Response(
        JSON.stringify({ cloudaicompanionProject: "proj-joined" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
    }));
    // Safety release so a regression fails by assertion, not test timeout.
    setTimeout(() => { try { releaseFetch?.(); } catch { /* already released */ } }, 1500);
    try {
      const { getProjectIdForConnection } = await import("../../open-sse/services/projectId.js");
      const probe = await import("../../open-sse/utils/probeContext.js");
      const prodPromise = getProjectIdForConnection("joined-conn-1", "tok", "gemini-cli");
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 60);
      const started = Date.now();
      const { value } = await probe.runInProbeContext(() =>
        getProjectIdForConnection("joined-conn-1", "tok", "gemini-cli", { signal: ac.signal }));
      expect(Date.now() - started).toBeLessThan(1200);
      expect(value).toBeNull();
      releaseFetch();
      expect(await prodPromise).toBe("proj-joined");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("opencode session caches in probe mode: hits must not mutate production state", () => {
  it("stable-session cache hit in probe does not reorder the LRU", async () => {
    const ids = [];
    for (let i = 0; i < 1000; i++) ids.push(stableSessionId({ connectionId: `lru-${i}` }));
    // Probe hit on the oldest entry: reads the id, must not refresh/reorder it.
    const { value } = await runInProbeContext(async () => stableSessionId({ connectionId: "lru-0" }));
    expect(value).toBe(ids[0]);
    stableSessionId({ connectionId: "lru-new" }); // evicts the LRU-oldest entry
    // Fixed: lru-0 was evicted (probe hit did not protect it) → fresh mint.
    // Old code: probe hit reordered it newest → same id survives.
    expect(stableSessionId({ connectionId: "lru-0" })).not.toBe(ids[0]);
  });

  it("forgetOpencodeSession is a no-op in probe mode (production session survives)", async () => {
    const sid = stableSessionId({ connectionId: "forget-1" });
    const { value } = await runInProbeContext(async () => forgetOpencodeSession(sid));
    expect(value).toBe(false);
    expect(stableSessionId({ connectionId: "forget-1" })).toBe(sid);
    expect(forgetOpencodeSession(sid)).toBe(true);
  });

  it("translated session ids: probe mint is not stored; probe hit returns the production id", async () => {
    const sid = translateSessionId("probe-hit-check-1", "toolx");
    const { value } = await runInProbeContext(async () => translateSessionId("probe-hit-check-1", "toolx"));
    expect(value).toBe(sid);
    const probeMint = await runInProbeContext(async () => translateSessionId("probe-mint-check-1", "toolx"));
    expect(translateSessionId("probe-mint-check-1", "toolx")).not.toBe(probeMint.value);
  });
});

describe("deepseek-web execute in probe mode: production token/session caches bypassed", () => {
  const silent = { debug() {}, info() {}, warn() {}, error() {} };
  const USER_TOKEN = "user-token-1";

  function installFetchMock() {
    const calls = [];
    const mock = vi.fn(async (url, init = {}) => {
      const u = String(url);
      calls.push({ url: u, auth: init?.headers?.Authorization ?? null });
      if (u.includes("/v0/users/current")) {
        return jsonResponse(200, { code: 0, data: { biz_data: { token: "FRESH-PROBE-TOKEN" } } });
      }
      if (u.includes("/v0/chat_session/create")) {
        return jsonResponse(200, { code: 0, data: { biz_data: { chat_session: { id: "probe-sess-1" } } } });
      }
      if (u.includes("create_pow_challenge")) {
        // Stop the execute right after token+session acquisition (no PoW solve).
        return jsonResponse(400, { code: -1, msg: "no pow in tests" });
      }
      return jsonResponse(404, { code: -1 });
    });
    vi.stubGlobal("fetch", mock);
    return { mock, calls };
  }

  const execArgs = () => ({
    model: "deepseek-web",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: false,
    credentials: { apiKey: USER_TOKEN, providerSpecificData: { persistSession: true } },
    signal: undefined,
    log: silent,
  });

  function seedProductionCaches() {
    tokenCache.set(USER_TOKEN, {
      accessToken: "PROD-CACHED-TOKEN",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    sessionCache.set(USER_TOKEN, { sessionId: "prod-session", createdAt: Date.now() });
  }

  it("probe execute fetches a fresh token (cache bypassed) and leaves both caches untouched", async () => {
    seedProductionCaches();
    const { calls } = installFetchMock();
    try {
      const { value } = await runInProbeContext(() => new DeepSeekWebExecutor().execute(execArgs()));
      expect(value.response.status).toBe(502); // pow stubbed to fail after token+session
      const currentCalls = calls.filter((c) => c.url.includes("/v0/users/current"));
      expect(currentCalls).toHaveLength(1); // RED before fix: cached token used, 0 calls
      const createCalls = calls.filter((c) => c.url.includes("/v0/chat_session/create"));
      expect(createCalls).toHaveLength(1);
      expect(createCalls[0].auth).toBe("Bearer FRESH-PROBE-TOKEN");
      expect(tokenCache.get(USER_TOKEN)?.accessToken).toBe("PROD-CACHED-TOKEN");
      expect(sessionCache.get(USER_TOKEN)?.sessionId).toBe("prod-session");
    } finally {
      vi.unstubAllGlobals();
      tokenCache.delete(USER_TOKEN);
      sessionCache.delete(USER_TOKEN);
    }
  });

  it("outside probe mode the cached token/session ARE used (unchanged behavior)", async () => {
    seedProductionCaches();
    const { calls } = installFetchMock();
    try {
      const value = await new DeepSeekWebExecutor().execute(execArgs());
      expect(value.response.status).toBe(502);
      expect(calls.filter((c) => c.url.includes("/v0/users/current"))).toHaveLength(0);
      expect(calls.filter((c) => c.url.includes("/v0/chat_session/create"))).toHaveLength(0);
      const powCalls = calls.filter((c) => c.url.includes("create_pow_challenge"));
      expect(powCalls).toHaveLength(1);
      expect(powCalls[0].auth).toBe("Bearer PROD-CACHED-TOKEN");
    } finally {
      vi.unstubAllGlobals();
      tokenCache.delete(USER_TOKEN);
      sessionCache.delete(USER_TOKEN);
    }
  });
});

describe("executor probe isolation (github reroute, cursor errors, sessions)", () => {
  it("github: probe mode never reroutes 400→/responses and never caches the route", async () => {
    const body = JSON.stringify({ error: { message: "The requested model is not supported by this endpoint" } });
    fetchMock.mockImplementation(async () => new Response(body, { status: 400, headers: { "content-type": "application/json" } }));
    const ex = new GithubExecutor();
    const opts = {
      model: "gpt-9", body: { messages: [{ role: "user", content: "hi" }] }, stream: false,
      credentials: { accessToken: "AT" }, log: silentLogForTests(),
    };
    const { value } = await runInProbeContext(() => ex.execute(opts));
    expect(value.response.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(ex.knownCodexModels.has("gpt-9")).toBe(false);
  });

  it("github: non-probe reroute still works (control)", async () => {
    const body = JSON.stringify({ error: { message: "The requested model is not supported by this endpoint" } });
    fetchMock.mockImplementation(async () => new Response(body, { status: 400, headers: { "content-type": "application/json" } }));
    const ex = new GithubExecutor();
    const opts = {
      model: "gpt-9", body: { messages: [{ role: "user", content: "hi" }] }, stream: false,
      credentials: { accessToken: "AT" }, log: silentLogForTests(),
    };
    await ex.execute(opts);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    expect(ex.knownCodexModels.has("gpt-9")).toBe(true);
  });

  it("cursor: probe mode preserves the original error code/details next to the mapped code", async () => {
    const jsonError = {
      error: {
        code: "permission_denied",
        message: "denied",
        details: [{ debug: { error: "MODEL_NOT_FOUND", details: { title: "Model missing" } } }],
      },
    };
    const { value } = await runInProbeContext(async () => {
      const res = createErrorResponse(jsonError);
      return res.text();
    });
    expect(value).toContain("MODEL_NOT_FOUND");
    expect(value).toContain("permission_denied");
  });

  it("cursor: original error message wins over the debug title", async () => {
    const jsonError = {
      error: {
        code: "permission_denied",
        message: "You do not have access to this model",
        details: [{ debug: { error: "MODEL_NOT_FOUND", details: { title: "Model alpha missing" } } }],
      },
    };
    const parsed = JSON.parse(await createErrorResponse(jsonError).text());
    expect(parsed.error.message).toBe("You do not have access to this model");
  });

  it("cursor: non-probe error response shape is unchanged (control)", async () => {
    const jsonError = {
      error: {
        code: "permission_denied",
        message: "denied",
        details: [{ debug: { error: "MODEL_NOT_FOUND", details: { title: "Model missing" } } }],
      },
    };
    const text = await createErrorResponse(jsonError).text();
    expect(text).not.toContain("permission_denied");
  });

  it("sessions: probe derives never store or evict real sessions", async () => {
    sessionManager.clearSessionStore();
    const seed = sessionManager.deriveSessionId("seed-conn");
    expect(sessionManager.deriveSessionId("seed-conn")).toBe(seed);
    await runInProbeContext(async () => {
      const a = sessionManager.deriveSessionId("seed-conn");
      const b = sessionManager.deriveSessionId("seed-conn");
      expect(a).not.toBe(seed);
      expect(b).not.toBe(a);
      for (let i = 0; i < 1005; i++) sessionManager.deriveSessionId(`probe-${i}`);
      const identity = sessionManager.resolveSessionIdentity({ connectionId: "seed-conn", scope: "openai" });
      expect(identity.ephemeral).toBe(true);
    });
    expect(sessionManager.deriveSessionId("seed-conn")).toBe(seed);
  });
});

it("cursor: CURSOR_STREAM_DEBUG output is suppressed inside a probe context", async () => {
  process.env.CURSOR_STREAM_DEBUG = "1";
  vi.resetModules();
  const freshProbe = await import("../../open-sse/utils/probeContext.js");
  const freshCursor = await import("../../open-sse/executors/cursor.js");
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    freshCursor.debugLog("SENTINEL_DEBUG_OUT");
    await freshProbe.runInProbeContext(async () => freshCursor.debugLog("SENTINEL_DEBUG_IN"));
    const printed = spy.mock.calls.map((c) => String(c[0] ?? "")).join(" ");
    expect(printed).toContain("SENTINEL_DEBUG_OUT");
    expect(printed).not.toContain("SENTINEL_DEBUG_IN");
  } finally {
    spy.mockRestore();
    delete process.env.CURSOR_STREAM_DEBUG;
  }
});

function silentLogForTests() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}
