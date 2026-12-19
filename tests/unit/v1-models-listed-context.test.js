// /v1/models reads a custom OpenAI-compatible node's /models listing directly
// (fetchCompatibleModels) when the node has no synced catalog. The listing's own
// context must win over the name-based guess, whatever field it uses (vLLM says
// max_model_len), and the fetch must go through the SSRF guard like the
// dashboard's provider models route does.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as proxyFetch from "open-sse/utils/proxyFetch.js";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
  getModelMeta: vi.fn(async () => ({})),
  getSettings: vi.fn(async () => ({})),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/db/repos/modelMetaRepo.js", () => ({ getModelMeta: db.getModelMeta }));
vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => ({})),
}));

const { buildModelsList, GET } = await import("../../src/app/api/v1/models/route.js");

const PROVIDER = "openai-compatible-chat-listed-ctx";
const MODEL = "DeepSeek-4.1-Flash-1214-BRRR";
const originalFetch = globalThis.fetch;
const fetchStub = vi.fn();
const nodeCalls = () => fetchStub.mock.calls.filter(([url]) => String(url).startsWith("http://127.0.0.1:"));

function connection(baseUrl = "http://127.0.0.1:8000/v1/") {
  return {
    id: "conn-1",
    provider: PROVIDER,
    isActive: true,
    apiKey: "sk-x",
    providerSpecificData: { prefix: "LCTX", baseUrl },
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  db.getCombos.mockResolvedValue([]);
  db.getCustomModels.mockResolvedValue([]);
  db.getModelMeta.mockResolvedValue({});
  fetchStub.mockReset();
  globalThis.fetch = fetchStub;
});
afterEach(() => {
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
});

describe("/v1/models live listing of a custom node", () => {
  it("advertises vLLM's max_model_len instead of the name-based guess", async () => {
    db.getProviderConnections.mockResolvedValue([connection()]);
    fetchStub.mockResolvedValue(json({ object: "list", data: [{ id: MODEL, owned_by: "vllm", max_model_len: 1048576 }] }));

    const models = await buildModelsList(["llm"]);
    const model = models.find((m) => m.id === `LCTX/${MODEL}`);
    expect(model).toBeDefined();
    expect(model.context_length).toBe(1048576);
  });

  it.each(["visible", "all"])("fills a selected model's context in scope %s", async (scope) => {
    const node = connection();
    node.providerSpecificData.enabledModels = [`LCTX/${MODEL}`];
    db.getProviderConnections.mockResolvedValue([node]);
    fetchStub.mockResolvedValue(json({ data: [
      { id: MODEL, max_model_len: 1048576 },
      { id: "unselected-model", max_model_len: 262144 },
    ] }));

    const models = await buildModelsList(["llm"], { scope });
    expect(models.filter((m) => m.id.startsWith("LCTX/"))).toEqual([
      expect.objectContaining({ id: `LCTX/${MODEL}`, context_length: 1048576 }),
    ]);
    expect(nodeCalls()).toHaveLength(1);
    expect(nodeCalls()[0][1].headers["x-9r-internal-models-fetch"]).toBe("1");
  });

  it.each(["synced catalog", "saved metadata"])("uses context from %s without fetching", async (source) => {
    const node = connection();
    node.providerSpecificData.enabledModels = [MODEL];
    if (source === "synced catalog") {
      node.modelCatalog = { models: [{ id: MODEL, contextLength: 524288 }] };
    } else {
      db.getModelMeta.mockResolvedValue({ [`LCTX|${MODEL}`]: { contextWindow: 524288 } });
    }
    db.getProviderConnections.mockResolvedValue([node]);

    const models = await buildModelsList(["llm"], { scope: "visible" });
    expect(models.find((m) => m.id === `LCTX/${MODEL}`)?.context_length).toBe(524288);
    expect(nodeCalls()).toHaveLength(0);
  });

  it("fills a missing window without replacing measured reasoning", async () => {
    const node = connection();
    node.providerSpecificData.enabledModels = [MODEL];
    node.modelCatalog = { models: [{ id: MODEL, capabilities: { maxOutput: 16384 } }] };
    db.getProviderConnections.mockResolvedValue([node]);
    db.getModelMeta.mockResolvedValue({ [`LCTX|${MODEL}`]: { reasoning: true } });
    fetchStub.mockResolvedValue(json({ data: [
      { id: MODEL, max_model_len: 1048576, reasoning: false, max_completion_tokens: 4096 },
    ] }));

    const models = await buildModelsList(["llm"], { scope: "visible" });
    expect(models.find((m) => m.id === `LCTX/${MODEL}`)).toMatchObject({
      context_length: 1048576,
      max_completion_tokens: 16384,
      capabilities: { reasoning: true },
    });
  });

  it("keeps the account proxy and validates redirects when fetching a selected model", async () => {
    const node = connection();
    Object.assign(node.providerSpecificData, {
      enabledModels: [MODEL],
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://proxy.invalid:3128",
      strictProxy: true,
    });
    db.getProviderConnections.mockResolvedValue([node]);
    const proxied = vi.spyOn(proxyFetch, "proxyAwareFetch").mockResolvedValue(new Response(null, {
      status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" },
    }));

    const models = await buildModelsList(["llm"], { scope: "visible" });
    expect(models.find((m) => m.id === `LCTX/${MODEL}`)?.context_length).toBe(128000);
    expect(proxied).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:8000/v1/models",
      expect.objectContaining({ redirect: "manual" }),
      expect.objectContaining({ connectionProxyUrl: "http://proxy.invalid:3128", strictProxy: true }));
    expect(nodeCalls()).toHaveLength(0);
  });

  it("keeps a selected model visible when the internal fetch guard skips discovery", async () => {
    const node = connection();
    node.providerSpecificData.enabledModels = [MODEL];
    db.getProviderConnections.mockResolvedValue([node]);

    const response = await GET(new Request("http://router.invalid/v1/models", {
      headers: { "x-9r-internal-models-fetch": "1" },
    }));
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.find((m) => m.id === `LCTX/${MODEL}`)?.context_length).toBe(128000);
    expect(nodeCalls()).toHaveLength(0);
  });

  it("uses the fallback context for a selected model when discovery fails", async () => {
    const node = connection();
    node.providerSpecificData.enabledModels = [MODEL];
    db.getProviderConnections.mockResolvedValue([node]);
    fetchStub.mockRejectedValue(new TypeError("fetch failed"));

    const models = await buildModelsList(["llm"], { scope: "visible" });
    expect(models.find((m) => m.id === `LCTX/${MODEL}`)?.context_length).toBe(128000);
    expect(nodeCalls()).toHaveLength(1);
  });

  it("keeps the selection empty when every enabled model is unavailable", async () => {
    const node = connection();
    node.providerSpecificData.enabledModels = [MODEL];
    node.modelCatalog = { models: [{ id: MODEL, availability: "unavailable" }] };
    db.getProviderConnections.mockResolvedValue([node]);
    fetchStub.mockResolvedValue(json({ data: [{ id: "unselected-model" }] }));

    const models = await buildModelsList(["llm"], { scope: "all" });
    expect(models.some((m) => m.id.startsWith("LCTX/"))).toBe(false);
    expect(nodeCalls()).toHaveLength(0);
  });

  it.each([false, true])("uses the contributing account even when another lists the ID (combo: %s)", async (combo) => {
    const first = connection();
    const second = connection("http://127.0.0.1:8001/v1/");
    const duplicate = connection("http://127.0.0.1:8002/v1/");
    second.id = "conn-2";
    duplicate.id = "conn-3";
    first.providerSpecificData.enabledModels = [MODEL];
    second.providerSpecificData.enabledModels = [MODEL, "model-on-account-2"];
    duplicate.providerSpecificData.enabledModels = [MODEL];
    db.getProviderConnections.mockResolvedValue([first, second, duplicate]);
    if (combo) db.getCombos.mockResolvedValue([{ name: "local-combo", models: ["LCTX/model-on-account-2"] }]);
    fetchStub.mockImplementation(async (url) => {
      if (String(url).includes(":8000")) return json({ data: [
        { id: MODEL, max_model_len: 1048576 },
        { id: "model-on-account-2", max_model_len: 8192 },
      ] });
      if (String(url).includes(":8001")) return json({ data: [
        { id: MODEL, max_model_len: 262144 },
        { id: "model-on-account-2", max_model_len: 524288 },
      ] });
      return json({ data: [] });
    });

    const models = await buildModelsList(["llm"], { scope: "visible" });
    expect(models.find((m) => m.id === `LCTX/${MODEL}`)?.context_length).toBe(1048576);
    expect(models.find((m) => m.id === "LCTX/model-on-account-2")?.context_length).toBe(524288);
    if (combo) expect(models.find((m) => m.id === "local-combo")?.context_length).toBe(524288);
    expect(nodeCalls().map(([url]) => String(url))).toEqual([
      "http://127.0.0.1:8000/v1/models",
      "http://127.0.0.1:8001/v1/models",
    ]);
  });

  it("does not follow a redirect from the configured origin to cloud metadata", async () => {
    db.getProviderConnections.mockResolvedValue([connection()]);
    fetchStub.mockResolvedValue(new Response("", {
      status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" },
    }));

    const models = await buildModelsList(["llm"]);
    expect(models.some((m) => m.id.startsWith("LCTX/"))).toBe(false);
    // Other catalogs may be fetched too; only the node's own calls matter here.
    const nodeCalls = fetchStub.mock.calls.filter(([url]) => /127\.0\.0\.1|169\.254/.test(String(url)));
    expect(nodeCalls.map(([url]) => String(url))).toEqual(["http://127.0.0.1:8000/v1/models"]);
    // Manual redirect handling is what lets the guard re-check the hop.
    expect(nodeCalls[0][1]?.redirect).toBe("manual");
  });

  it("logs a fixed code when the guard blocks the listing, never the upstream text", async () => {
    db.getProviderConnections.mockResolvedValue([connection()]);
    fetchStub.mockResolvedValue(new Response("", {
      status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" },
    }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await buildModelsList(["llm"]);
      const lines = log.mock.calls.map((args) => args.join(" "));
      const blocked = lines.filter((line) => line.includes("discovery_blocked_url"));
      expect(blocked).toHaveLength(1);
      expect(blocked[0]).toContain(PROVIDER);
      expect(blocked[0]).not.toMatch(/169\.254|Blocked URL/);
    } finally {
      log.mockRestore();
    }
  });

  it("stays quiet when a local node is simply down", async () => {
    db.getProviderConnections.mockResolvedValue([connection()]);
    fetchStub.mockRejectedValue(new TypeError("fetch failed"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await buildModelsList(["llm"]);
      expect(log.mock.calls.some((args) => args.join(" ").includes(PROVIDER))).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  it("ignores a flagged contextLength estimate when max_model_len is present", async () => {
    const node = connection();
    node.providerSpecificData.enabledModels = [MODEL];
    db.getProviderConnections.mockResolvedValue([node]);
    fetchStub.mockResolvedValue(json({
      data: [{ id: MODEL, contextLengthEstimated: true, contextLength: 1_000_000, max_model_len: 8192 }],
    }));

    const model = (await buildModelsList(["llm"], { scope: "visible" }))
      .find((m) => m.id === `LCTX/${MODEL}`);
    expect(model?.context_length).toBe(8192);
  });

  it("marks name-based fallback context as estimated for compatible providers", async () => {
    const node = connection();
    node.providerSpecificData.enabledModels = [MODEL];
    db.getProviderConnections.mockResolvedValue([node]);
    fetchStub.mockRejectedValue(new TypeError("fetch failed"));

    const model = (await buildModelsList(["llm"], { scope: "visible" }))
      .find((m) => m.id === `LCTX/${MODEL}`);
    expect(model?.context_length).toBeGreaterThan(0);
    expect(model?.contextLengthEstimated).toBe(true);
  });

  it.each([false, true])("isolates variants on different accounts (shared upstream metadata: %s)", async (shared) => {
    if (shared) {
      db.getModelMeta.mockResolvedValue({ [`${PROVIDER}|${MODEL}`]: {
        contextWindow: 1048576, contextSource: "provider",
      } });
    }
    const long = connection();
    const short = { ...connection("http://127.0.0.1:8001/v1"), id: "conn-2" };
    long.providerSpecificData.enabledModels = ["long"];
    short.providerSpecificData.enabledModels = ["short"];
    db.getProviderConnections.mockResolvedValue([long, short]);
    db.getCustomModels.mockResolvedValue(["long", "short"].map((id) => ({
      providerAlias: PROVIDER, id, type: "llm", upstreamModelId: MODEL,
    })));
    db.getCombos.mockResolvedValue([{ name: "quick", models: ["LCTX/short"] }]);
    fetchStub.mockImplementation(async (url) => json({
      data: [{ id: MODEL, max_model_len: String(url).includes(":8001") ? 8192 : 1048576 }],
    }));

    const models = await buildModelsList(["llm"], { scope: "visible" });
    const windowFor = (id) => models.find((m) => m.id === id)?.context_length;
    expect([windowFor("LCTX/long"), windowFor("LCTX/short"), windowFor("quick")])
      .toEqual([1048576, 8192, 8192]);
  });

  it("flags gateway estimates on unknown built-in models, aliases and nested combos", async () => {
    const node = connection();
    node.providerSpecificData.enabledModels = [MODEL];
    db.getProviderConnections.mockResolvedValue([node, {
      ...connection(), id: "other", provider: "openai", providerSpecificData: { enabledModels: ["unlisted-example"] },
    }]);
    db.getModelAliases.mockResolvedValueOnce({ nick: `LCTX/${MODEL}` });
    db.getCombos.mockResolvedValue([{ name: "inner", models: ["nick"] }, { name: "outer", models: ["inner"] }]);
    const models = await buildModelsList(["llm"], { scope: "visible", skipDynamicFetch: true });
    for (const id of ["inner", "outer", "/unlisted-example"]) {
      expect(models.find((m) => m.id.endsWith(id))?.contextLengthEstimated).toBe(true);
    }
  });

  it("uses the latest context and reasoning observations independently", async () => {
    const node = connection();
    node.providerSpecificData.enabledModels = [MODEL];
    node.modelCatalog = {
      lastSuccessAt: "2023-01-01T00:00:00Z",
      models: [{ id: MODEL, contextLength: 8192, capabilities: { reasoning: false } }],
    };
    db.getProviderConnections.mockResolvedValue([node]);
    db.getModelMeta.mockResolvedValue({ [`LCTX|${MODEL}`]: {
      contextWindow: 1048576, contextCheckedAt: "2022-01-01T00:00:00Z",
      reasoning: true, reasoningCheckedAt: "2024-01-01T00:00:00Z", checkedAt: "2024-01-01T00:00:00Z",
    } });
    const models = await buildModelsList(["llm"], { scope: "visible" });
    expect(models.find((m) => m.id === `LCTX/${MODEL}`)).toMatchObject({
      context_length: 8192, capabilities: { reasoning: true },
    });
    expect(nodeCalls()).toHaveLength(0);
  });
});
