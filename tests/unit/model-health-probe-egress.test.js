// Probe egress guarantees (Codex audit round 6):
//   1. a model-health probe never follows redirects (a cross-origin 3xx
//      would replay custom credential headers such as x-api-key);
//   2. an embedding probe honours the connection's own proxy policy — a
//      strict pool with no usable proxy refuses before any egress;
//   3. Qoder's error-envelope stderr line (which carries body text) is
//      silent inside a probe.
// Nothing leaves the process: the repo-root undici fetch is mocked and
// every credential is fake.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mockRootUndiciFetch, unmockRootUndiciFetch } from "../helpers/undiciFetchMock.js";

const fetchMock = vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
const savedEnv = {};

let proxyAwareFetch;
let runInProbeContext;
let handleEmbeddingsCore;
let wrapQoderSSE;

beforeAll(async () => {
  for (const k of PROXY_ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  vi.resetModules();
  mockRootUndiciFetch(fetchMock);
  ({ proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js"));
  ({ runInProbeContext } = await import("../../open-sse/utils/probeContext.js"));
  ({ handleEmbeddingsCore } = await import("../../open-sse/handlers/embeddingsCore.js"));
  ({ __test__: { wrapQoderSSE } } = await import("../../open-sse/executors/qoder.js"));
}, 60_000);

afterAll(() => {
  unmockRootUndiciFetch();
  for (const k of PROXY_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("redirects", () => {
  it("inside a probe the request is sent with redirect: manual", async () => {
    fetchMock.mockClear();
    await runInProbeContext(() => proxyAwareFetch("https://upstream.invalid/v1/messages", {
      method: "POST", headers: { "x-api-key": "sk-fake-x" }, body: "{}",
    }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
  });

  it("an explicit follow is overridden inside a probe; redirect: error is kept", async () => {
    fetchMock.mockClear();
    await runInProbeContext(() => proxyAwareFetch("https://upstream.invalid/a", { redirect: "follow" }));
    await runInProbeContext(() => proxyAwareFetch("https://upstream.invalid/b", { redirect: "error" }));
    expect(fetchMock.mock.calls.map(([, o]) => o.redirect)).toEqual(["manual", "error"]);
  });

  it("outside a probe the caller's redirect handling is unchanged", async () => {
    fetchMock.mockClear();
    await proxyAwareFetch("https://upstream.invalid/c", {});
    expect(fetchMock.mock.calls[0][1].redirect).toBeUndefined();
  });
});

describe("OpenCode executor (own TLS transport)", () => {
  it("forwards the probe's redirect: manual to opencodeTlsFetch", async () => {
    vi.resetModules();
    const calls = [];
    vi.doMock("../../open-sse/services/opencodeTlsClient.js", async (importOriginal) => ({
      ...(await importOriginal()),
      opencodeTlsFetch: async (url, init) => {
        calls.push({ url, redirect: init.redirect });
        return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "hi" } }] }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      },
    }));
    mockRootUndiciFetch(fetchMock);
    const { OpenCodeExecutor } = await import("../../open-sse/executors/opencode.js");
    const { runInProbeContext: run } = await import("../../open-sse/utils/probeContext.js");
    const executor = new OpenCodeExecutor();
    await run(() => executor.execute({
      model: "big-pickle", body: { model: "big-pickle", messages: [{ role: "user", content: "hi" }] },
      stream: false, credentials: {}, log: null,
    })).catch(() => {});
    vi.doUnmock("../../open-sse/services/opencodeTlsClient.js");
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.redirect === "manual")).toBe(true);
  }, 60_000);
});

describe("embedding probe proxy policy", () => {
  it("strict proxy pool with no resolvable proxy → refused, no direct egress", async () => {
    fetchMock.mockClear();
    const { value } = await runInProbeContext(() => handleEmbeddingsCore({
      body: { model: "text-embedding-3-small", input: "test" },
      modelInfo: { provider: "openai", model: "text-embedding-3-small" },
      credentials: {
        apiKey: "sk-fake-x",
        providerSpecificData: { strictProxy: true, connectionProxyPoolId: "pool-1", connectionProxyEnabled: false },
      },
      log: null,
    }));
    expect(value.success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("connection proxy configured → the probe goes through a proxy dispatcher", async () => {
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ embedding: [0.1] }] }), {
      status: 200, headers: { "content-type": "application/json" },
    }));
    await runInProbeContext(() => handleEmbeddingsCore({
      body: { model: "text-embedding-3-small", input: "test" },
      modelInfo: { provider: "openai", model: "text-embedding-3-small" },
      credentials: {
        apiKey: "sk-fake-x",
        providerSpecificData: { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:7890", strictProxy: true },
      },
      log: null,
    }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].dispatcher?.constructor?.name).toBe("ProxyAgent");
  });
});

describe("Qoder error-envelope log", () => {
  const frame = (statusCodeValue, body) => `data: ${JSON.stringify({ statusCodeValue, body })}\n\n`;
  const upstream = (chunks) => new Response(new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    },
  }));
  const ok = JSON.stringify({ choices: [{ delta: { content: "hi" } }] });

  it("is silent inside a probe, visible outside", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runInProbeContext(async () => {
        const wrapped = await wrapQoderSSE(upstream([frame(200, ok), frame(500, "secret-ish upstream body")]), "qoder/auto");
        await wrapped.text();
      });
      expect(spy.mock.calls.flat().join(" ")).not.toContain("secret-ish upstream body");

      const wrapped = await wrapQoderSSE(upstream([frame(200, ok), frame(500, "visible upstream body")]), "qoder/auto");
      await wrapped.text();
      expect(spy.mock.calls.flat().join(" ")).toContain("visible upstream body");
    } finally {
      spy.mockRestore();
    }
  });
});
