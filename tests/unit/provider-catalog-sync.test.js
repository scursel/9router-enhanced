// The shared provider catalog: upstream's engine plus what this fork adds to it
// (compatible nodes, egress policy, tiers, admin-only refresh, kill switch).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetCatalogPool } from "../helpers/providerCatalogs.js";

const h = vi.hoisted(() => ({ connections: [], admin: false, proxy: {} }));

vi.mock("@/lib/db/repos/connectionsRepo.js", async (importOriginal) => ({
  ...(await importOriginal()),
  ...(await import("../helpers/providerCatalogs.js")).catalogRepo(() => h.connections),
}));
vi.mock("@/models", () => ({
  getProviderConnectionById: async (id) => h.connections.find((conn) => conn.id === id) || null,
}));
vi.mock("@/lib/auth/requireDashboardAdmin.js", () => ({ requireDashboardAdmin: async () => h.admin }));
vi.mock("@/dashboardGuard.js", () => ({ hasValidCliToken: async (request) => request.headers.get("x-9r-cli-token") === "internal" }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: async () => h.proxy }));

const { GET, POST } = await import("@/app/api/providers/[id]/models/route.js");
const { discoverConnectionModels } = await import("@/lib/modelCatalog/discovery.js");
const { getProviderCatalog, startProviderModelSync } = await import("@/lib/modelCatalog/sync.js");
const { modelsUrlFromBase } = await import("@/lib/network/discoveryTransport.js");

const NODE = "openai-compatible-chat-test";
const node = (over = {}) => ({
  id: "node-1", provider: NODE, apiKey: "fixture-key", isActive: true,
  providerSpecificData: { baseUrl: "http://127.0.0.1:8000/v1" }, ...over,
});
const vendor = (provider, over = {}) => ({
  id: `${provider}-1`, provider, apiKey: "fixture-key", isActive: true, providerSpecificData: {}, ...over,
});
const list = (data, extra = {}) => Response.json({ data, ...extra });
const call = async (handler, id) => {
  const reply = await handler(new Request("http://localhost/x"), { params: Promise.resolve({ id }) });
  return { status: reply.status, body: await reply.json() };
};
let fetchStub;

beforeEach(() => {
  resetCatalogPool();
  Object.assign(h, { connections: [node()], admin: false, proxy: {} });
  fetchStub = vi.fn(async () => list([{ id: "m1" }]));
  vi.stubGlobal("fetch", fetchStub);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  delete globalThis.__routerModelSync;
});

describe("compatible nodes share the provider catalog", () => {
  it("lists a local node, asks it on every open and falls back to the saved list", async () => {
    expect((await call(GET, "node-1")).body.models.map((m) => m.id)).toEqual(["m1"]);
    fetchStub.mockImplementation(async () => list([{ id: "m2" }]));
    expect((await call(GET, "node-1")).body.models.map((m) => m.id)).toEqual(["m2"]);
    fetchStub.mockImplementation(async () => { throw new Error("connect ECONNREFUSED SENTINEL"); });
    const { body } = await call(GET, "node-1");
    expect(body.models.map((m) => m.id)).toEqual(["m2"]);
    expect(body.warningCode).toBe("discovery_network_error");
    expect(JSON.stringify(body)).not.toContain("SENTINEL");
  });

  it("lists a node without an API key", async () => {
    h.connections = [node({ apiKey: undefined })];
    expect((await call(GET, "node-1")).body.models).toHaveLength(1);
    expect(fetchStub.mock.calls[0][1].headers.Authorization).toBeUndefined();
  });

  it("sends Anthropic-style credentials to Anthropic-compatible nodes", async () => {
    h.connections = [node({ provider: "anthropic-compatible-test" })];
    await call(GET, "node-1");
    const { headers } = fetchStub.mock.calls[0][1];
    expect(headers["x-api-key"]).toBe("fixture-key");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("relays only recognized warning codes from a chained router", async () => {
    fetchStub.mockImplementation(async () => list([{ id: "m1" }], { warningCode: "discovery_blocked_url" }));
    expect((await call(GET, "node-1")).body.warningCode).toBe("discovery_blocked_url");
    resetCatalogPool();
    fetchStub.mockImplementation(async () => list([{ id: "m1" }], { warningCode: "<b>free text</b>" }));
    expect((await call(GET, "node-1")).body.warningCode).toBeUndefined();
  });

  it("builds the /models URL from a chat endpoint", () => {
    for (const path of ["chat/completions", "messages", "responses"]) {
      expect(modelsUrlFromBase(`https://example.com/v1/${path}`)).toBe("https://example.com/v1/models");
    }
  });
});

describe("public lists", () => {
  it("OpenCode Zen without a key is listed even after a failed account test", async () => {
    h.connections = [vendor("opencode", { apiKey: undefined, testStatus: "error" })];
    expect((await getProviderCatalog("opencode")).models).toHaveLength(1);
  });

  it("an account with a key in error is still left alone", async () => {
    h.connections = [vendor("alims-intl", { testStatus: "error" })];
    expect((await getProviderCatalog("alims-intl")).models).toHaveLength(0);
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe("saved rows", () => {
  it("keeps price tiers, kinds and measured windows", async () => {
    h.connections = [vendor("cline", { apiKey: undefined, accessToken: "fixture-token" })];
    fetchStub.mockImplementation(async () => list([
      { id: "free", pricing: { prompt: "0", completion: "0" } },
      { id: "paid", pricing: { prompt: "0.001", completion: "0.002" }, context_length: 163840 },
    ]));
    const { models } = await getProviderCatalog("cline", true);
    const byId = Object.fromEntries(models.map((m) => [m.id, m]));
    expect(byId.free.tier).toBe("free");
    expect(byId.paid).toMatchObject({ tier: "paid", contextLength: 163840, pricing: { prompt: 0.001, completion: 0.002 } });
  });
});

describe("chained routers", () => {
  it("never saves a window the other router only estimated", async () => {
    fetchStub.mockImplementation(async () => list([{ id: "guess", context_length: 200000, contextLengthEstimated: true }]));
    const { models: [guess] } = await getProviderCatalog(NODE, true);
    expect(guess.contextLengthEstimated).toBe(true);
    expect(guess.contextLength).toBeUndefined();
  });
});

describe("credentials follow the connection's egress policy", () => {
  it("fixed vendor URLs refuse redirects", async () => {
    await discoverConnectionModels(vendor("openrouter"));
    expect(fetchStub.mock.calls[0][1].redirect).toBe("error");
  });

  it("makes no request when the required proxy is unavailable", async () => {
    h.proxy = { connectionProxyEnabled: true, connectionProxyUrl: "", strictProxy: true };
    for (const conn of [vendor("openrouter"), vendor("gemini"), vendor("minimax"), node()]) {
      await expect(discoverConnectionModels(conn)).rejects.toThrow(/blocked/i);
    }
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("does not follow a node's redirect to another origin with the key", async () => {
    fetchStub.mockImplementation(async () => new Response(null, {
      status: 302, headers: { location: "http://169.254.169.254/latest" },
    }));
    const { body } = await call(GET, "node-1");
    expect(body.warningCode).toBe("discovery_blocked_url");
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("keeps the Gemini key out of the URL", async () => {
    fetchStub.mockImplementation(async () => Response.json({ models: [{ name: "models/gemini-x" }] }));
    await discoverConnectionModels(vendor("gemini"));
    const [url, init] = fetchStub.mock.calls[0];
    expect(String(url)).not.toContain("fixture-key");
    expect(init.headers["x-goog-api-key"]).toBe("fixture-key");
  });
});

describe("who may trigger a sync", () => {
  it("POST needs a dashboard admin", async () => {
    expect((await call(POST, "node-1")).status).toBe(403);
    expect(fetchStub).not.toHaveBeenCalled();
    h.admin = true;
    expect((await call(POST, "node-1")).status).toBe(200);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("?fresh=1 bypasses the saved list for the internal token only", async () => {
    h.connections = [vendor("openrouter")];
    await getProviderCatalog("openrouter");
    const calls = fetchStub.mock.calls.length;
    const ask = (headers) => GET(new Request("http://localhost/x?fresh=1", { headers }),
      { params: Promise.resolve({ id: "openrouter-1" }) });
    await ask({ authorization: "Bearer sk-any" });
    expect(fetchStub).toHaveBeenCalledTimes(calls);
    await ask({ "x-9r-cli-token": "internal" });
    expect(fetchStub.mock.calls.length).toBeGreaterThan(calls);
  });

  it("concurrent refreshes of one provider share a single request", async () => {
    await Promise.all([getProviderCatalog(NODE, true), getProviderCatalog(NODE, true), getProviderCatalog(NODE)]);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("does not retry a failed provider until its backoff ends", async () => {
    h.connections = [vendor("openrouter")];
    fetchStub.mockImplementation(async () => new Response("SENTINEL_BODY", { status: 500 }));
    expect(JSON.stringify(await getProviderCatalog("openrouter"))).not.toContain("SENTINEL_BODY");
    const calls = fetchStub.mock.calls.length;
    await getProviderCatalog("openrouter");
    expect(fetchStub).toHaveBeenCalledTimes(calls);
  });

  it("CONNECTION_MODEL_SYNC=off stops the scheduler but not a manual refresh", async () => {
    vi.stubEnv("CONNECTION_MODEL_SYNC", "off");
    startProviderModelSync();
    expect(globalThis.__routerModelSync).toBeUndefined();
    h.admin = true;
    expect((await call(POST, "node-1")).body.models).toHaveLength(1);
  });
});
