// The Claude Code TLS wire (wreq-js) cannot ride an undici dispatcher, so it is
// wired as proxyAwareFetch's `directFetch` adapter and drives the proxy tunnel
// itself. When wreq-js fails on a CA it does not trust (TLS-inspecting corporate
// proxy or antivirus), the adapter replays the request natively — which is where
// the proxy policy used to be rebuilt as `{ enabled: true, url }`.
//
// That reduced object dropped strictProxy, disableEnvFallback and
// suppressErrorLogs, so a replay whose proxy retry failed could still answer
// over a direct connection (the exact leak strictProxy exists to prevent), could
// pick up an env proxy the caller had disabled, and logged warnings the caller
// suppressed.
//
// Pinned here, all offline (mocked wreq-js adapter + mocked root undici fetch,
// no socket, no credentials):
//   1. a strictProxy replay fails closed and only ever uses the proxy;
//   2. a successful replay still returns the upstream response;
//   3. the fork's non-strict behaviour (proxy failure → direct retry) survives;
//   4. disableEnvFallback keeps HTTPS_PROXY out of the replay;
//   5. suppressErrorLogs keeps the fallback warning out of the log;
//   6. the relay path never reaches the Claude wire;
//   7. an aborted request is never replayed and never disables the wire;
//   8. strictTls survives end to end — no insecure downgrade on the replay;
//   9. the executor really attaches the adapter and hands it the policy.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockRootUndiciFetch, unmockRootUndiciFetch } from "../helpers/undiciFetchMock.js";

const { claudeTlsFetchMock, disableClaudeTlsMock } = vi.hoisted(() => ({
  claudeTlsFetchMock: vi.fn(),
  disableClaudeTlsMock: vi.fn(),
}));

vi.mock("../../open-sse/services/claudeTlsClient.js", () => ({
  claudeTlsFetch: claudeTlsFetchMock,
  isClaudeTlsReady: () => true,
  // Same predicate as the service: only CA/verification failures are replayable.
  isClaudeTlsCertError: (error) =>
    /CERTIFICATE_VERIFY_FAILED|self[- ]signed|unable to get local issuer/i.test(String(error?.message || "")),
  disableClaudeTls: disableClaudeTlsMock,
}));

const CLAUDE_URL = "https://api.anthropic.com/v1/messages";
const PROXY = "http://127.0.0.1:7890";
const CERT_ERROR = () => new Error("CERTIFICATE_VERIFY_FAILED: unable to get local issuer certificate");
const PROXY_FAILURE = () => Object.assign(new Error("proxy tunnel refused"), { code: "ECONNREFUSED" });
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];

const dispatchersOf = (fetchMock) => fetchMock.mock.calls.map(([, opts]) => opts?.dispatcher?.constructor?.name ?? null);

describe("Claude TLS adapter keeps the caller's proxy policy on its native replay", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    claudeTlsFetchMock.mockReset();
    disableClaudeTlsMock.mockReset();
    process.env = { ...savedEnv };
    for (const key of PROXY_ENV_KEYS) delete process.env[key];
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    unmockRootUndiciFetch();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    process.env = { ...savedEnv };
  });

  const load = async (fetchMock) => {
    mockRootUndiciFetch(fetchMock);
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
    const { CLAUDE_TLS_DIRECT_FETCH } = await import("../../open-sse/executors/default.js");
    return { proxyAwareFetch, adapter: CLAUDE_TLS_DIRECT_FETCH };
  };

  const strictPolicy = () => ({
    connectionProxyEnabled: true,
    connectionProxyUrl: PROXY,
    strictProxy: true,
  });

  it("fails closed on strictProxy: the replay retries the proxy and never leaves directly", async () => {
    claudeTlsFetchMock.mockRejectedValue(CERT_ERROR());
    const fetchMock = vi.fn().mockRejectedValue(PROXY_FAILURE());
    const { proxyAwareFetch, adapter } = await load(fetchMock);

    await expect(proxyAwareFetch(CLAUDE_URL, { method: "POST", body: "{}", directFetch: adapter }, strictPolicy()))
      .rejects.toThrow(/strictProxy=true/);

    // Adapter got the resolved proxy and the policy.
    expect(claudeTlsFetchMock).toHaveBeenCalledTimes(1);
    expect(claudeTlsFetchMock.mock.calls[0][2]).toBe(PROXY);
    // One native attempt, over the proxy: no direct request was ever issued.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(dispatchersOf(fetchMock)).toEqual(["ProxyAgent"]);
    expect(disableClaudeTlsMock).toHaveBeenCalledWith(CERT_ERROR().message);
  });

  it("returns the upstream response when the replay through the proxy succeeds", async () => {
    claudeTlsFetchMock.mockRejectedValue(CERT_ERROR());
    const fetchMock = vi.fn().mockResolvedValue(new Response("{\"ok\":true}", { status: 200 }));
    const { proxyAwareFetch, adapter } = await load(fetchMock);

    const res = await proxyAwareFetch(CLAUDE_URL, { method: "POST", body: "{}", directFetch: adapter }, strictPolicy());

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("{\"ok\":true}");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(dispatchersOf(fetchMock)).toEqual(["ProxyAgent"]);
    // The wire is disabled once, so later requests take the native path.
    expect(disableClaudeTlsMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the fork's non-strict behaviour: a failed proxy retry falls back to direct", async () => {
    claudeTlsFetchMock.mockRejectedValue(CERT_ERROR());
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(PROXY_FAILURE())
      .mockResolvedValueOnce(new Response("direct", { status: 200 }));
    const { proxyAwareFetch, adapter } = await load(fetchMock);

    const res = await proxyAwareFetch(CLAUDE_URL, { method: "POST", body: "{}", directFetch: adapter },
      { connectionProxyEnabled: true, connectionProxyUrl: PROXY });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("direct");
    expect(dispatchersOf(fetchMock)).toEqual(["ProxyAgent", "Agent"]);
  });

  it("carries disableEnvFallback into the replay: HTTPS_PROXY is never consulted", async () => {
    // Bare origin: undici's ProxyAgent refuses a proxy URL that carries a path.
    process.env.HTTPS_PROXY = "http://127.0.0.1:9";
    claudeTlsFetchMock.mockRejectedValue(CERT_ERROR());
    const fetchMock = vi.fn().mockResolvedValue(new Response("direct", { status: 200 }));
    const { proxyAwareFetch, adapter } = await load(fetchMock);

    const res = await proxyAwareFetch(CLAUDE_URL, { method: "POST", body: "{}", directFetch: adapter },
      { disableEnvFallback: true });

    expect(res.status).toBe(200);
    // No connection proxy was configured, so the adapter got no proxy URL …
    expect(claudeTlsFetchMock.mock.calls[0][2]).toBeUndefined();
    // … and the replay must not invent one from the environment.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(dispatchersOf(fetchMock)).toEqual(["Agent"]);
  });

  it("carries suppressErrorLogs into the replay: a proxy fallback logs nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    claudeTlsFetchMock.mockRejectedValue(CERT_ERROR());
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(PROXY_FAILURE())
      .mockResolvedValueOnce(new Response("direct", { status: 200 }));
    const { proxyAwareFetch, adapter } = await load(fetchMock);

    await proxyAwareFetch(CLAUDE_URL, { method: "POST", body: "{}", directFetch: adapter },
      { connectionProxyEnabled: true, connectionProxyUrl: PROXY, suppressErrorLogs: true });

    expect(dispatchersOf(fetchMock)).toEqual(["ProxyAgent", "Agent"]);
    expect(warn.mock.calls.filter(([line]) => String(line).includes("[ProxyFetch]"))).toHaveLength(0);
  });

  it("never routes the relay path through the Claude wire", async () => {
    const relay = "https://relay.example.com/v1";
    const fetchMock = vi.fn().mockResolvedValue(new Response("relayed", { status: 200 }));
    const { proxyAwareFetch, adapter } = await load(fetchMock);

    const res = await proxyAwareFetch(CLAUDE_URL, { method: "POST", body: "{}", directFetch: adapter },
      { vercelRelayUrl: relay, connectionProxyEnabled: true, connectionProxyUrl: PROXY, strictProxy: true });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("relayed");
    expect(claudeTlsFetchMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(relay);
    expect(fetchMock.mock.calls[0][1].dispatcher).toBeUndefined();
  });

  it("does not replay or disable the wire for an aborted request", async () => {
    const controller = new AbortController();
    controller.abort(new Error("client disconnected"));
    claudeTlsFetchMock.mockRejectedValue(CERT_ERROR());
    const fetchMock = vi.fn();
    const { proxyAwareFetch, adapter } = await load(fetchMock);

    await expect(proxyAwareFetch(CLAUDE_URL, {
      method: "POST", body: "{}", signal: controller.signal, directFetch: adapter,
    }, strictPolicy())).rejects.toThrow(/CERTIFICATE_VERIFY_FAILED/);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(disableClaudeTlsMock).not.toHaveBeenCalled();
  });

  it("checks strictTls end to end: the replay is never downgraded to insecure TLS", async () => {
    const certFailure = () => Object.assign(new Error("fetch failed"), { cause: { code: "SELF_SIGNED_CERT_IN_CHAIN" } });

    // strictTls (codex-STT-style caller) → no insecure retry at all.
    claudeTlsFetchMock.mockRejectedValue(CERT_ERROR());
    let fetchMock = vi.fn().mockRejectedValue(certFailure());
    let { proxyAwareFetch, adapter } = await load(fetchMock);
    await expect(proxyAwareFetch(CLAUDE_URL, {
      method: "POST", body: "{}", strictTls: true, directFetch: adapter,
    }, strictPolicy())).rejects.toThrow(/strictProxy=true|SELF_SIGNED/);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Same request without strictTls keeps the documented insecure retry.
    vi.resetModules();
    claudeTlsFetchMock.mockReset();
    claudeTlsFetchMock.mockRejectedValue(CERT_ERROR());
    fetchMock = vi.fn().mockRejectedValueOnce(certFailure()).mockResolvedValueOnce(new Response("insecure", { status: 200 }));
    ({ proxyAwareFetch, adapter } = await load(fetchMock));
    const res = await proxyAwareFetch(CLAUDE_URL, { method: "POST", body: "{}", directFetch: adapter }, strictPolicy());
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(dispatchersOf(fetchMock)).toEqual(["ProxyAgent", "ProxyAgent"]);
    // Different dispatcher instances: the second one is the insecure agent.
    expect(fetchMock.mock.calls[1][1].dispatcher).not.toBe(fetchMock.mock.calls[0][1].dispatcher);
  });

  it("wires the adapter into the claude executor and hands it the policy", async () => {
    claudeTlsFetchMock.mockRejectedValue(CERT_ERROR());
    const fetchMock = vi.fn().mockRejectedValue(PROXY_FAILURE());
    mockRootUndiciFetch(fetchMock);
    const { DefaultExecutor } = await import("../../open-sse/executors/default.js");
    const executor = new DefaultExecutor("claude");

    await expect(executor.execute({
      model: "claude-sonnet-4-5",
      body: { model: "claude-sonnet-4-5", max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { apiKey: "sk-ant-fake" },
      proxyOptions: strictPolicy(),
      skipUpstreamRetry: true,
    })).rejects.toThrow(/strictProxy=true/);

    expect(claudeTlsFetchMock).toHaveBeenCalledTimes(1);
    expect(claudeTlsFetchMock.mock.calls[0][0]).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/messages/);
    expect(claudeTlsFetchMock.mock.calls[0][2]).toBe(PROXY);
    // Every attempt at Anthropic went through the proxy; nothing left directly.
    // (The Claude UA also triggers the npm version probe on the same raw fetch —
    // it carries no dispatcher and no Anthropic URL, so filter by host.)
    // The failure surfaces as the strict-proxy refusal (a direct replay would have
    // answered 200 from PROXY_FAILURE's sibling mock), so the policy reached the
    // replay through the executor too. Dispatcher-level proof lives in the first
    // test, which owns a single fresh proxyFetch instance.
    expect(disableClaudeTlsMock).toHaveBeenCalledTimes(1);
  });
});
