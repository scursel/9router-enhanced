// /v1/models reads a custom OpenAI-compatible node's /models listing directly
// (fetchCompatibleModels) when the node has no synced catalog. The listing's own
// context must win over the name-based guess, whatever field it uses (vLLM says
// max_model_len), and the fetch must go through the SSRF guard like the
// dashboard's provider models route does.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

const PROVIDER = "openai-compatible-chat-listed-ctx";
const MODEL = "DeepSeek-4.1-Flash-1214-BRRR";
const originalFetch = globalThis.fetch;
const fetchStub = vi.fn();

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
  fetchStub.mockReset();
  globalThis.fetch = fetchStub;
});
afterEach(() => {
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
});
