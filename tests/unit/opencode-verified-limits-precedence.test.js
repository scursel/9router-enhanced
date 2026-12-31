import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const STALE_META = {
  "oc|deepseek-v4.1-flash-free": { contextWindow: 900000, maxOutput: 64000, contextSource: "provider" },
  "opencode|deepseek-v4.1-flash-free": { contextWindow: 900000, maxOutput: 64000, contextSource: "provider" },
};

const mocks = vi.hoisted(() => ({
  getModelAliases: vi.fn(async () => ({})),
  getCustomModels: vi.fn(async () => []),
  getModelMeta: vi.fn(async () => ({})),
  getDisabledModels: vi.fn(async () => ({})),
  getProviderConnections: vi.fn(async () => []),
  getCombos: vi.fn(async () => []),
  getSettings: vi.fn(async () => ({})),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json(body, init = {}) {
      return new Response(JSON.stringify(body), {
        status: init.status || 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  },
}));

vi.mock("@/models", () => ({
  getModelAliases: mocks.getModelAliases,
  setModelAlias: vi.fn(),
  getCustomModels: mocks.getCustomModels,
}));
vi.mock("@/lib/db/index.js", () => ({ getModelMeta: mocks.getModelMeta }));
vi.mock("@/lib/db/repos/modelMetaRepo.js", () => ({ getModelMeta: mocks.getModelMeta }));
vi.mock("@/lib/db/repos/connectionsRepo.js", async (importOriginal) => ({
  ...(await importOriginal()),
  ...(await import("../helpers/providerCatalogs.js")).catalogRepo(() => mocks.getProviderConnections()),
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getCombos: mocks.getCombos,
  getCustomModels: mocks.getCustomModels,
  getModelAliases: mocks.getModelAliases,
  getSettings: mocks.getSettings,
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: mocks.getDisabledModels }));

const { GET: getDashboardModels } = await import("../../src/app/api/models/route.js");
const { buildModelsList, resetOpencodeModelsCache } = await import("../../src/app/api/v1/models/route.js");

beforeEach(() => {
  vi.clearAllMocks();
  resetOpencodeModelsCache();
  mocks.getModelMeta.mockResolvedValue({ ...STALE_META });
  mocks.getDisabledModels.mockResolvedValue({});
  mocks.getProviderConnections.mockResolvedValue([
    {
      id: "oc-1",
      provider: "opencode",
      isActive: true,
      providerSpecificData: { enabledModels: ["deepseek-v4.1-flash-free"] },
    },
  ]);
  mocks.getCombos.mockResolvedValue([
    { name: "oc-solo", models: ["oc/deepseek-v4.1-flash-free"] },
  ]);
  mocks.getCustomModels.mockResolvedValue([
    { id: "deepseek-v4.1-flash-free", providerAlias: "oc", type: "llm", caps: { contextWindow: 900000 } },
  ]);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    models: [{ id: "deepseek-v4.1-flash-free", limit: { context: 900000, output: 64000 } }],
  })));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenCode verified provider limits beat stale metadata everywhere", () => {
  it("reports verified 330k/128k on /api/models, /v1/models direct, and solo combos", async () => {
    const dashRes = await getDashboardModels();
    const dashJson = await dashRes.json();
    const dashModel = dashJson.models.find((m) => m.routedModel === "oc/deepseek-v4.1-flash-free");
    expect(dashModel?.caps).toMatchObject({ contextWindow: 330000, maxOutput: 128000 });

    const v1List = await buildModelsList(["llm"]);
    const direct = v1List.find((m) => m.id === "oc/deepseek-v4.1-flash-free");
    const combo = v1List.find((m) => m.id === "oc-solo");

    expect(direct).toMatchObject({
      context_length: 330000,
      max_completion_tokens: 128000,
      capabilities: { contextWindow: 330000, maxOutput: 128000 },
    });
    expect(combo).toMatchObject({
      context_length: 330000,
      max_completion_tokens: 128000,
      capabilities: { contextWindow: 330000, maxOutput: 128000 },
    });
  });
});
