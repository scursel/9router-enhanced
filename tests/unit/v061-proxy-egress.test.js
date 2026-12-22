// Egress isolation for the capabilities v0.6.1 adds. All offline: the root
// undici fetch is mocked, so nothing leaves the process and no credentials are
// real.
//
// The v0.6.1 MiniMax live-catalog resolver was written against the ambient
// global fetch — it took no proxy policy at all. That is a leak for an operator
// who isolates a connection: the discovery request carries the MiniMax key and
// would reach api.minimax.io from the direct IP even when the connection says
// strictProxy. It now takes the connection policy like the fork's grok-cli
// resolver does, which is what these cases pin:
//   1. strictProxy + a proxy that fails → no request is issued direct;
//   2. strictProxy + "proxy enabled but empty URL" → refuses before any egress;
//   3. a resolved proxy is used for both model endpoints;
//   4. disableEnvFallback keeps HTTPS_PROXY out of the discovery;
//   5. the cache identity includes the policy, so a policy switch is not
//      answered from another connection's cached list.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockRootUndiciFetch } from "../helpers/undiciFetchMock.js";

// The root undici mock is registered ONCE with a delegating fetch: registering
// it per test leaves the earlier real module resolved for later imports, which
// silently sends "mocked" cases to the network. Each case swaps `fetchState.impl`.
const { fetchState } = vi.hoisted(() => ({ fetchState: { impl: null } }));
mockRootUndiciFetch((...args) => fetchState.impl(...args));

// One key per case: the resolver caches by key+policy, so a shared key would let
// a later case be answered from an earlier case's entry.
let keySeq = 0;
const freshKey = () => `sk-minimax-fake-${++keySeq}`;
const PROXY = "http://127.0.0.1:7890";
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];

const MODEL_LIST = { data: [{ id: "MiniMax-M4" }, { id: "MiniMax-M3.1-Flash" }] };
const proxyFailure = () => Object.assign(new Error("proxy tunnel refused"), { code: "ECONNREFUSED" });
const dispatchersOf = (fetchMock) => fetchMock.mock.calls.map(([, opts]) => opts?.dispatcher?.constructor?.name ?? null);
const directCalls = (fetchMock) => dispatchersOf(fetchMock).filter((name) => name !== "ProxyAgent").length;

describe("v0.6.1 capability egress keeps the connection's network policy", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...savedEnv };
    for (const key of PROXY_ENV_KEYS) delete process.env[key];
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    fetchState.impl = null;
  });

  afterAll(() => {
    process.env = { ...savedEnv };
  });

  // Callers that isolate a connection hand in proxyAwareFetch plus the policy
  // (the routes do exactly that); the resolver's own default stays the ambient
  // fetch so an unconfigured connection keeps the official behaviour.
  const loadResolver = async (fetchMock) => {
    fetchState.impl = fetchMock;
    vi.resetModules();
    const mod = await import("../../open-sse/services/minimaxModels.js");
    const proxy = await import("../../open-sse/utils/proxyFetch.js");
    const resolve = (conn, policy) => mod.resolveMiniMaxModels(conn, proxy.proxyAwareFetch, false, policy);
    return { resolveMiniMaxModels: resolve, raw: mod.resolveMiniMaxModels };
  };

  const connection = () => ({ id: "conn-minimax-1", provider: "minimax", apiKey: freshKey() });

  const strictPolicy = (extra = {}) => ({
    connectionProxyEnabled: true,
    connectionProxyUrl: PROXY,
    strictProxy: true,
    ...extra,
  });

  it("strictProxy fails closed: a dead proxy never produces a direct model-discovery request", async () => {
    const fetchMock = vi.fn().mockRejectedValue(proxyFailure());
    const { resolveMiniMaxModels } = await loadResolver(fetchMock);

    const result = await resolveMiniMaxModels(connection(), strictPolicy());

    // No live list: the caller falls back to the static catalog. Whether the
    // proxy agent fails at dispatch or before it, the invariant is the same:
    // nothing was ever sent over a direct dispatcher.
    expect(result).toBeNull();
    expect(directCalls(fetchMock)).toBe(0);
    expect(dispatchersOf(fetchMock).every((name) => name === "ProxyAgent")).toBe(true);
  });

  it("strictProxy with an enabled-but-empty proxy refuses before any request", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(MODEL_LIST), { status: 200 }));
    const { resolveMiniMaxModels } = await loadResolver(fetchMock);

    const result = await resolveMiniMaxModels(connection(), {
      connectionProxyEnabled: true,
      connectionProxyUrl: "",
      strictProxy: true,
    });

    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("routes both model endpoints through the resolved proxy", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(MODEL_LIST), { status: 200 }));
    const { resolveMiniMaxModels } = await loadResolver(fetchMock);

    const result = await resolveMiniMaxModels(connection(), strictPolicy());

    expect(result.models.map((m) => m.id)).toEqual(expect.arrayContaining(["MiniMax-M4", "MiniMax-M3.1-Flash"]));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual([
      "https://api.minimax.io/v1/models",
      "https://api.minimax.io/anthropic/v1/models",
    ]);
    // The key rides the request the proxy carries, never a direct socket.
    expect(dispatchersOf(fetchMock)).toEqual(["ProxyAgent", "ProxyAgent"]);
  });

  it("disableEnvFallback keeps HTTPS_PROXY out of model discovery", async () => {
    process.env.HTTPS_PROXY = "http://127.0.0.1:9999";
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(MODEL_LIST), { status: 200 }));
    const { resolveMiniMaxModels } = await loadResolver(fetchMock);

    await resolveMiniMaxModels(connection(), {
      connectionProxyEnabled: false,
      connectionProxyUrl: "",
      disableEnvFallback: true,
    });

    // Nothing configured and the env proxy explicitly disabled: the call goes
    // direct, and it must not be dressed up as a proxied request.
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    expect(dispatchersOf(fetchMock).every((name) => name === "Agent" || name === null)).toBe(true);
    expect(dispatchersOf(fetchMock)).not.toContain("ProxyAgent");
  });

  it("keys the cache on the policy so a strict connection is not served another's list", async () => {
    const fetchMock = vi.fn(async (url) => new Response(
      JSON.stringify({ data: [{ id: String(url).includes("/anthropic/") ? "MiniMax-M4" : "MiniMax-M4" }] }),
      { status: 200 },
    ));
    const { resolveMiniMaxModels } = await loadResolver(fetchMock);
    const conn = connection();

    await resolveMiniMaxModels(conn, strictPolicy());
    const strictCalls = fetchMock.mock.calls.length;
    expect(strictCalls).toBe(2);

    // Same key, different egress: the second call must not reuse the entry.
    await resolveMiniMaxModels(conn, {
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:7891",
      strictProxy: true,
    });
    expect(fetchMock.mock.calls.length).toBe(strictCalls + 2);

    // Same key AND same policy: served from cache, no new egress.
    await resolveMiniMaxModels(conn, {
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:7891",
      strictProxy: true,
    });
    expect(fetchMock.mock.calls.length).toBe(strictCalls + 2);
  });

  it("keeps the resolver usable with an injected transport (offline callers, tests)", async () => {
    const injected = vi.fn().mockResolvedValue(new Response(JSON.stringify(MODEL_LIST), { status: 200 }));

    const { raw } = await loadResolver(vi.fn());
    const result = await raw(connection(), injected, null);

    expect(result.models.length).toBeGreaterThan(0);
    expect(injected).toHaveBeenCalledTimes(2);
    // The policy is handed to the transport as the third argument, unchanged shape.
    expect(injected.mock.calls[0][2]).toBeNull();
  });
});
