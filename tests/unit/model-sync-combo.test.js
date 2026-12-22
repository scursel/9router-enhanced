import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/repos/connectionsRepo.js", async (importOriginal) => ({
  ...(await importOriginal()),
  ...(await import("../helpers/providerCatalogs.js")).catalogRepo(async () => (await import("@/lib/localDb")).getProviderConnections()),
}));
vi.mock("@/lib/localDb", () => ({
  getModelAliases: vi.fn(async () => ({})),
  getComboByName: vi.fn(async () => null),
  getProviderNodes: vi.fn(async () => []),
  getProviderConnections: vi.fn(async () => []),
}));

import { getComboModels } from "../../src/sse/services/model.js";
import { getComboByName, getProviderConnections } from "@/lib/localDb";

beforeEach(() => {
  vi.clearAllMocks();
  getComboByName.mockImplementation(async () => null);
  getProviderConnections.mockImplementation(async () => []);
});

function catalogConn(provider, models) {
  return { id: `${provider}-1`, provider, isActive: true, modelCatalog: { models, lastSuccessAt: new Date().toISOString(), lastError: null } };
}

describe("combo member filtering against synced catalogs", () => {
  it("keeps the stored combo untouched when nothing is catalogued", async () => {
    getComboByName.mockResolvedValue({ name: "mix", models: ["bai/m1", "orcarouter/m2"] });
    expect(await getComboModels("mix")).toEqual(["bai/m1", "orcarouter/m2"]);
  });

  it("keeps a member absent only once (temporarily-absent)", async () => {
    getComboByName.mockResolvedValue({ name: "mix", models: ["bai/wobbly"] });
    getProviderConnections.mockResolvedValue([
      catalogConn("bai", [{ id: "wobbly", availability: "temporarily-absent", missingSyncs: 1 }]),
    ]);
    expect(await getComboModels("mix")).toEqual(["bai/wobbly"]);
  });

  it("keeps a member when a second account still offers it", async () => {
    getComboByName.mockResolvedValue({ name: "mix", models: ["bai/shared"] });
    getProviderConnections.mockResolvedValue([
      catalogConn("bai", [{ id: "shared", availability: "unavailable", missingSyncs: 2 }]),
      catalogConn("bai", [{ id: "shared", availability: "available", missingSyncs: 0 }]),
    ]);
    expect(await getComboModels("mix")).toEqual(["bai/shared"]);
  });

  it("matches gateway-prefixed ids against bare member models", async () => {
    getComboByName.mockResolvedValue({ name: "mix", models: ["orcarouter/claude-sonnet-5"] });
    getProviderConnections.mockResolvedValue([
      catalogConn("orcarouter", [{ id: "anthropic/claude-sonnet-5", availability: "available", missingSyncs: 0 }]),
    ]);
    expect(await getComboModels("mix")).toEqual(["orcarouter/claude-sonnet-5"]);
  });

  it("fails open when every member is confirmed unavailable (the catalog is a hint, not an authority)", async () => {
    getComboByName.mockResolvedValue({ name: "mix", models: ["bai/dead-a", "bai/dead-b"] });
    getProviderConnections.mockResolvedValue([
      catalogConn("bai", [
        { id: "dead-a", availability: "unavailable", missingSyncs: 2 },
        { id: "dead-b", availability: "unavailable", missingSyncs: 2 },
      ]),
    ]);
    // Emptying the list would hand handleComboChat zero members and 503 without
    // calling any provider. Route the stored combo and surface the real error.
    expect(await getComboModels("mix")).toEqual(["bai/dead-a", "bai/dead-b"]);
  });

  it("never touches aliases or custom-node prefixes: unresolvable members pass through", async () => {
    getComboByName.mockResolvedValue({ name: "mix", models: ["myalias", "local-qwen/model"] });
    expect(await getComboModels("mix")).toEqual(["myalias", "local-qwen/model"]);
  });

  it("does not treat a failed first sync (empty models, no lastSuccessAt) as a catalog", async () => {
    getComboByName.mockResolvedValue({ name: "mix", models: ["cl/z-ai/glm-5.2"] });
    getProviderConnections.mockResolvedValue([
      { id: "cline-1", provider: "cline", isActive: true, modelCatalog: { models: [], lastError: "network error", lastAttemptAt: new Date().toISOString() } },
    ]);
    expect(await getComboModels("mix")).toEqual(["cl/z-ai/glm-5.2"]);
  });

  it("keeps unlisted passthrough members after a successful Cline catalog sync", async () => {
    getComboByName.mockResolvedValue({ name: "mix", models: ["cl/z-ai/glm-5.2", "cl/anthropic/claude-sonnet-4.6"] });
    getProviderConnections.mockResolvedValue([
      catalogConn("cline", [
        { id: "anthropic/claude-sonnet-4.6", availability: "available" },
        { id: "openai/gpt-5.4", availability: "available" },
      ]),
    ]);
    expect(await getComboModels("mix")).toEqual(["cl/z-ai/glm-5.2", "cl/anthropic/claude-sonnet-4.6"]);
  });

});
