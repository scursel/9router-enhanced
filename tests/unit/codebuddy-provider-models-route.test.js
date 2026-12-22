import fs from "node:fs";
import { resetCatalogPool } from "../helpers/providerCatalogs.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ connection: null }));
vi.mock("@/lib/db/repos/connectionsRepo.js", async (importOriginal) => ({
  ...(await importOriginal()),
  ...(await import("../helpers/providerCatalogs.js")).catalogRepo(() => [db.connection]),
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => [db.connection],
  getCombos: async () => [],
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/models", () => ({
  getProviderConnectionById: async (id) => (id === db.connection?.id ? db.connection : null),
  // The resolver now resolves the connection egress policy like every other
  // discovery resolver in this route (stage 4 fork guard).
  getProxyPoolById: async () => null,
}));

const { GET } = await import("../../src/app/api/providers/[id]/models/route.js");
const { clearCodeBuddyModelCache } = await import("../../open-sse/services/codebuddyModels.js");
const { setProviderCapsSource } = await import("../../open-sse/providers/capabilities.js");
const { setProviderThinkingLevelsSource } = await import("../../open-sse/providers/thinkingLevels.js");
const { LIVE_CATALOG_PROVIDERS } = await import("../../src/shared/utils/selectableModels.js");

const liveModels = [{
  id: "minimax-m4",
  name: "MiniMax-M4",
  maxInputTokens: 1200000,
  maxOutputTokens: 222000,
  supportsImages: true,
  supportsReasoning: true,
  supportsToolCall: true,
  onlyReasoning: true,
  reasoning: { canDisableThinking: false, supportedEfforts: ["low", "high"] },
}];

beforeEach(() => {
  clearCodeBuddyModelCache();
  db.connection = {
    id: "cb-conn-1",
    provider: "codebuddy-cn",
    isActive: true,
    accessToken: "token-1",
    providerSpecificData: {},
  };
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: { models: liveModels } }),
  })));
});

afterEach(() => {
  clearCodeBuddyModelCache();
  setProviderCapsSource(null);
  setProviderThinkingLevelsSource(null);
  vi.unstubAllGlobals();
});

beforeEach(resetCatalogPool);

describe("CodeBuddy dashboard live catalog", () => {
  it("serves the live catalog through the provider-models route with caps and levels", async () => {
    const res = await GET(new Request("http://localhost/api/providers/cb-conn-1/models"), {
      params: Promise.resolve({ id: "cb-conn-1" }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    const model = data.models.find((entry) => entry.id === "minimax-m4");
    expect(model).toMatchObject({
      id: "minimax-m4",
      name: "MiniMax-M4",
      contextLength: 1200000,
      isVL: true,
      isReasoning: true,
      thinking_levels: ["low", "high"],
    });
  });

  it("returns an empty list with a warning on upstream failure so callers keep static rows", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 503 })));
    const res = await GET(new Request("http://localhost/api/providers/cb-conn-1/models"), {
      params: Promise.resolve({ id: "cb-conn-1" }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.models).toEqual([]);
    // Fork route convention (stage 4): failures surface only as allowlisted
    // warningCodes, never free-text upstream messages.
    expect(data.warningCode).toBe("discovery_http_error");
  });

  it("registers both CodeBuddy providers in the shared and provider-page live catalog lists", () => {
    expect(LIVE_CATALOG_PROVIDERS).toEqual(expect.arrayContaining(["codebuddy-cn", "codebuddy-intl"]));
    const pageSource = fs.readFileSync(
      new URL("../../src/app/(dashboard)/dashboard/providers/[id]/page.js", import.meta.url),
      "utf-8"
    );
    expect(pageSource).toContain('"codebuddy-cn"');
    expect(pageSource).toContain('"codebuddy-intl"');
  });
});
