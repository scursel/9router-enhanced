// Task 2 — server import core + rules. Covers src/lib/modelImport/{internal,candidates,runImport,rules}.js.
import { describe, it, expect, vi, beforeEach } from "vitest";

const fakes = vi.hoisted(() => ({
  getApiKeys: vi.fn(),
  getProviderConnections: vi.fn(),
  getCustomModels: vi.fn(),
  getModelAliases: vi.fn(),
  getRemovedModels: vi.fn(async () => []),
  addCustomModel: vi.fn(),
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  addCustomModelTx: vi.fn(),
  hasAnyCustomModelTx: vi.fn(() => false),
  getDisabledTx: vi.fn(() => []),
  getRemovedModelsTx: vi.fn(() => []),
}));

vi.mock("@/lib/db/index.js", () => ({
  getApiKeys: fakes.getApiKeys,
  getProviderConnections: fakes.getProviderConnections,
  getCustomModels: fakes.getCustomModels,
  getModelAliases: fakes.getModelAliases,
  getRemovedModels: fakes.getRemovedModels,
  addCustomModel: fakes.addCustomModel,
  setModelMeta: vi.fn(async () => ({})),
  getSettings: fakes.getSettings,
  updateSettings: fakes.updateSettings,
  // Present so runImport's named imports link; the tx write path only
  // engages when a leaseOwner is passed (never in this suite).
  getAdapter: vi.fn(async () => ({ transaction: (fn) => fn() })),
  addCustomModelTx: fakes.addCustomModelTx,
  setModelMetaTx: vi.fn(),
  isLeaseHeldTx: vi.fn(() => true),
  hasAnyCustomModelTx: fakes.hasAnyCustomModelTx,
  getDisabledTx: fakes.getDisabledTx,
  getRemovedModelsTx: fakes.getRemovedModelsTx,
}));

vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: vi.fn(async () => "fake-machine-id"),
}));

const { internalBaseUrl, getInternalHeaders } = await import("@/lib/modelImport/internal.js");
const {
  resolveStorageAlias,
  importPrefixes,
  listImportCandidates,
  MAX_CONNECTION_ATTEMPTS,
} = await import("@/lib/modelImport/candidates.js");
const { runImport, IMPORT_TEST_CONCURRENCY } = await import("@/lib/modelImport/runImport.js");
const {
  getImportRule,
  listImportRules,
  saveImportRule,
  deleteImportRule,
} = await import("@/lib/modelImport/rules.js");

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// internal.js
// ---------------------------------------------------------------------------
describe("internalBaseUrl", () => {
  const originalPort = process.env.PORT;

  it("uses process.env.PORT when set", () => {
    process.env.PORT = "31337";
    try {
      expect(internalBaseUrl()).toBe("http://127.0.0.1:31337");
    } finally {
      if (originalPort === undefined) delete process.env.PORT;
      else process.env.PORT = originalPort;
    }
  });

  it("falls back to UPDATER_CONFIG.appPort when PORT unset", () => {
    delete process.env.PORT;
    try {
      expect(internalBaseUrl()).toBe("http://127.0.0.1:20128");
    } finally {
      if (originalPort !== undefined) process.env.PORT = originalPort;
    }
  });
});

describe("getInternalHeaders", () => {
  it("never sends Authorization, even with active api keys (CLI token only)", async () => {
    fakes.getApiKeys.mockResolvedValue([
      { key: "inactive-key", isActive: false },
      { key: "active-key", isActive: true },
    ]);
    const headers = await getInternalHeaders();
    expect(headers["Authorization"]).toBeUndefined();
    expect(headers["x-9r-cli-token"]).toBe("fake-machine-id");
    expect(headers["Content-Type"]).toBe("application/json");
  });

  it("omits Authorization when no api keys exist", async () => {
    fakes.getApiKeys.mockResolvedValue([]);
    const headers = await getInternalHeaders();
    expect(headers["Authorization"]).toBeUndefined();
  });

  it("fails open when getApiKeys throws", async () => {
    fakes.getApiKeys.mockRejectedValue(new Error("db down"));
    const headers = await getInternalHeaders();
    expect(headers["Authorization"]).toBeUndefined();
    expect(headers["x-9r-cli-token"]).toBe("fake-machine-id");
  });
});

// ---------------------------------------------------------------------------
// candidates.js
// ---------------------------------------------------------------------------
describe("resolveStorageAlias", () => {
  it("returns the provider id verbatim for openai-compatible connections", () => {
    expect(resolveStorageAlias("openai-compatible-foo")).toBe("openai-compatible-foo");
  });

  it("returns the provider id verbatim for anthropic-compatible connections", () => {
    expect(resolveStorageAlias("anthropic-compatible-foo")).toBe("anthropic-compatible-foo");
  });

  it("returns the provider alias for a regular registry provider", () => {
    // opencode's alias is "oc" in the registry (differs from its id)
    expect(resolveStorageAlias("opencode")).toBe("oc");
  });
});

describe("importPrefixes", () => {
  it("dedupes storageAlias, providerId, and alias", () => {
    const prefixes = importPrefixes("opencode");
    expect(new Set(prefixes).size).toBe(prefixes.length);
    expect(prefixes).toContain("opencode");
    expect(prefixes).toContain("oc");
  });

  it("adds qoder/qoder-cn cross prefixes for qoder", () => {
    const prefixes = importPrefixes("qoder");
    expect(prefixes).toContain("qoder");
    expect(prefixes).toContain("qoder-cn");
  });

  it("adds qoder/qoder-cn cross prefixes for qoder-cn", () => {
    const prefixes = importPrefixes("qoder-cn");
    expect(prefixes).toContain("qoder");
    expect(prefixes).toContain("qoder-cn");
  });

  it("does not add qoder prefixes for unrelated providers", () => {
    const prefixes = importPrefixes("openrouter");
    expect(prefixes).not.toContain("qoder");
  });
});

describe("listImportCandidates", () => {
  beforeEach(() => {
    fakes.getProviderConnections.mockResolvedValue([]);
    fakes.getCustomModels.mockResolvedValue([]);
    fakes.getModelAliases.mockResolvedValue({});
    fakes.getApiKeys.mockResolvedValue([]);
  });

  it("uses the active connection's /models route when one exists", async () => {
    fakes.getProviderConnections.mockResolvedValue([
      { id: "conn-inactive", isActive: false },
      { id: "conn-active", isActive: true },
    ]);
    fakes.getApiKeys.mockResolvedValue([{ key: "test-key", isActive: true }]);
    const fetchImpl = vi.fn(async (url, init) => {
      expect(String(url)).toContain("/api/providers/conn-active/models");
      // Verify internal headers are sent
      expect(init?.headers).toBeDefined();
      expect(init.headers["x-9r-cli-token"]).toBe("fake-machine-id");
      expect(init.headers["Authorization"]).toBeUndefined();
      return {
        ok: true,
        status: 200,
        json: async () => ({ models: [{ id: "openrouter/model-a", name: "Model A" }] }),
      };
    });

    const result = await listImportCandidates("openrouter", { fetchImpl });
    expect(result.source).toBe("connection");
    expect(result.connectionId).toBe("conn-active");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.candidates.map((c) => c.id)).toEqual(["model-a"]);
  });

  it("tries healthy accounts first and falls through an empty list to the next account", async () => {
    fakes.getProviderConnections.mockResolvedValue([
      { id: "conn-dead", isActive: true, testStatus: "error" },
      { id: "conn-empty", isActive: true, testStatus: "active" },
      { id: "conn-good", isActive: true, testStatus: "active" },
    ]);
    const calls = [];
    const fetchImpl = vi.fn(async (url) => {
      const id = String(url).match(/providers\/([^/]+)\/models/)[1];
      calls.push(id);
      const models = id === "conn-good" ? [{ id: "model-a" }] : [];
      return { ok: true, status: 200, json: async () => ({ models, warningCode: id === "conn-empty" ? "discovery_http_error" : undefined }) };
    });

    const result = await listImportCandidates("openrouter", { fetchImpl });
    expect(calls).toEqual(["conn-empty", "conn-good"]);
    expect(result.connectionId).toBe("conn-good");
    expect(result.candidates.map((c) => c.id)).toEqual(["model-a"]);
    expect(result.candidates[0].listingIncomplete).toBe(true);
    expect(result.warningCode).toBeUndefined();
  });

  it.each(["minimax", "qoder"])("keeps %s fallback candidates available along with their discovery warning", async (providerId) => {
    fakes.getProviderConnections.mockResolvedValue([{ id: "offline", isActive: true }]);
    const fetchImpl = async () => Response.json({
      models: [{ id: "fallback-model" }],
      warningCode: "discovery_http_error",
    });
    const result = await listImportCandidates(providerId, { fetchImpl });
    expect(result.source).toBe("connection");
    expect(result.warningCode).toBe("discovery_http_error");
    expect(result.candidates.map((candidate) => candidate.id)).toEqual(["fallback-model"]);
  });

  it("keeps the static rows in a mixed catalog identifiable", async () => {
    fakes.getProviderConnections.mockResolvedValue([{ id: "partial", isActive: true }]);
    const fetchImpl = async () => Response.json({
      models: [{ id: "listed" }, { id: "static", listingIncomplete: true }],
    });
    const result = await listImportCandidates("minimax", { fetchImpl });
    expect(result.candidates).toMatchObject([{ id: "listed" }, { id: "static", listingIncomplete: true }]);
  });

  it("stops after MAX_CONNECTION_ATTEMPTS accounts and reports the last warning", async () => {
    fakes.getProviderConnections.mockResolvedValue(
      Array.from({ length: 6 }, (_, i) => ({ id: `conn-${i}`, isActive: true })),
    );
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ models: [], warningCode: "discovery_http_error" }),
    }));

    const result = await listImportCandidates("zed", { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(MAX_CONNECTION_ATTEMPTS);
    expect(result.candidates).toEqual([]);
    expect(result.warningCode).toBe("discovery_http_error");
  });

  it("uses a later account when an earlier one errors, but throws when every attempt errors", async () => {
    fakes.getProviderConnections.mockResolvedValue([
      { id: "conn-1", isActive: true },
      { id: "conn-2", isActive: true },
    ]);
    const okSecond = vi.fn(async (url) => String(url).includes("conn-1")
      ? { ok: false, status: 401, json: async () => ({ error: "expired" }) }
      : { ok: true, status: 200, json: async () => ({ models: [{ id: "model-b" }, { id: "model-c", max_model_len: 8192 }] }) });
    const result = await listImportCandidates("openrouter", { fetchImpl: okSecond });
    expect(result.connectionId).toBe("conn-2");
    expect(result.candidates.find((c) => c.id === "model-b")?.listingIncomplete).toBe(true);
    const confirmed = result.candidates.find((c) => c.id === "model-c");
    expect(confirmed.contextLength).toBe(8192);
    expect(confirmed.listingIncomplete).toBeUndefined();

    const allFail = vi.fn(async () => ({ ok: false, status: 401, json: async () => ({ error: "expired" }) }));
    await expect(listImportCandidates("openrouter", { fetchImpl: allFail })).rejects.toThrow("expired");
  });

  it("throws when the connection's /models route responds non-OK", async () => {
    fakes.getProviderConnections.mockResolvedValue([{ id: "conn-1", isActive: true }]);
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: "boom" }),
    }));

    await expect(listImportCandidates("openrouter", { fetchImpl })).rejects.toThrow("boom");
  });

  it("falls back to HTTP status when non-OK body has no error field", async () => {
    fakes.getProviderConnections.mockResolvedValue([{ id: "conn-1", isActive: true }]);
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
    }));

    await expect(listImportCandidates("openrouter", { fetchImpl })).rejects.toThrow("HTTP 503");
  });

  it("falls back to the suggested-models catalog when no active connection but modelsFetcher exists", async () => {
    fakes.getProviderConnections.mockResolvedValue([]);
    fakes.getApiKeys.mockResolvedValue([{ key: "test-key", isActive: true }]);
    const fetchImpl = vi.fn(async (url, init) => {
      expect(String(url)).toContain("/api/providers/suggested-models?");
      expect(String(url)).toContain("url=");
      expect(String(url)).toContain("type=");
      // Verify internal headers are sent
      expect(init?.headers).toBeDefined();
      expect(init.headers["x-9r-cli-token"]).toBe("fake-machine-id");
      expect(init.headers["Authorization"]).toBeUndefined();
      return { ok: true, status: 200, json: async () => ({ data: [{ id: "model-b", name: "Model B" }] }) };
    });

    // alicode has a modelsFetcher in the registry (url + type "openai")
    const result = await listImportCandidates("alicode", { fetchImpl });
    expect(result.source).toBe("catalog");
    expect(result.connectionId).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("throws when the suggested-models catalog responds non-OK", async () => {
    fakes.getProviderConnections.mockResolvedValue([]);
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: "unauthorized" }),
    }));

    await expect(listImportCandidates("alicode", { fetchImpl })).rejects.toThrow("unauthorized");
  });

  it("falls back to HTTP status when catalog body has no error field", async () => {
    fakes.getProviderConnections.mockResolvedValue([]);
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
    }));

    await expect(listImportCandidates("alicode", { fetchImpl })).rejects.toThrow("HTTP 503");
  });

  it("reports source none with no connection and no modelsFetcher", async () => {
    fakes.getProviderConnections.mockResolvedValue([]);
    const fetchImpl = vi.fn();

    // groq has no active connection and (per registry) no modelsFetcher entry
    const result = await listImportCandidates("groq", { fetchImpl });
    expect(result.source).toBe("none");
    expect(result.candidates).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("folds the live /models list into existingIds for cursor/zed so none show as new", async () => {
    fakes.getProviderConnections.mockResolvedValue([{ id: "conn-1", isActive: true }]);
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        models: [
          { id: "cursor-fast", name: "Cursor Fast" },
          { id: "cursor-slow", name: "Cursor Slow" },
        ],
      }),
    }));

    const result = await listImportCandidates("cursor", { fetchImpl });
    expect(result.source).toBe("connection");
    expect(result.candidates.every((c) => c.alreadyImported)).toBe(true);
  });

  it("does not fold the live /models list into existingIds for a non-live-catalog provider", async () => {
    fakes.getProviderConnections.mockResolvedValue([{ id: "conn-1", isActive: true }]);
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ models: [{ id: "some-model", name: "Some Model" }] }),
    }));

    const result = await listImportCandidates("openrouter", { fetchImpl });
    expect(result.candidates.find((c) => c.id === "some-model").alreadyImported).toBe(false);
  });

  it("unions existingIds from static catalog, custom models, and prefixed aliases", async () => {
    fakes.getProviderConnections.mockResolvedValue([{ id: "conn-1", isActive: true }]);
    fakes.getCustomModels.mockResolvedValue([
      { providerAlias: "oc", id: "already-custom" },
      { providerAlias: "other-provider", id: "not-this-one" },
    ]);
    fakes.getModelAliases.mockResolvedValue({
      someAlias: "oc/already-aliased",
      otherAlias: "unrelated/other-model",
    });
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        models: [
          { id: "opencode/already-custom", name: "Already Custom" },
          { id: "opencode/already-aliased", name: "Already Aliased" },
          { id: "opencode/brand-new", name: "Brand New" },
        ],
      }),
    }));

    // opencode's storage alias is "oc" (differs from its id), exercising the
    // storageAlias-based existingIds union (custom models + prefixed aliases).
    const result = await listImportCandidates("opencode", { fetchImpl });
    const byId = Object.fromEntries(result.candidates.map((c) => [c.id, c]));
    expect(byId["already-custom"].alreadyImported).toBe(true);
    expect(byId["already-aliased"].alreadyImported).toBe(true);
    expect(byId["brand-new"].alreadyImported).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// runImport.js
// ---------------------------------------------------------------------------
describe("runImport", () => {
  const probeOk = async () => ({
    verdict: "ok", reasonCode: null, status: 200,
    accounts: [{ connectionId: "a1", ok: true, status: 200 }],
  });

  it("without testFirst, imports all models sequentially without probing", async () => {
    const addModel = vi.fn(async () => true);
    const probe = vi.fn(probeOk);

    const result = await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models: [{ id: "m1", kind: "llm", name: "M1" }, { id: "m2", kind: "llm", name: "M2" }],
      testFirst: false,
      deps: { probe, addModel },
    });

    expect(probe).not.toHaveBeenCalled();
    expect(addModel).toHaveBeenCalledTimes(2);
    expect(result.imported).toEqual(["m1", "m2"]);
    expect(result.failed).toEqual([]);
  });

  it("dedupes models by id", async () => {
    const addModel = vi.fn(async () => true);
    const result = await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models: [{ id: "m1", kind: "llm", name: "M1" }, { id: "m1", kind: "llm", name: "dup" }],
      testFirst: false,
      deps: { probe: vi.fn(probeOk), addModel },
    });
    expect(addModel).toHaveBeenCalledTimes(1);
    expect(result.imported).toEqual(["m1"]);
  });

  it("reports addModel failure without testFirst (no raw message)", async () => {
    const addModel = vi.fn(async ({ id }) => {
      if (id === "bad") throw new Error("insert failed SECRET");
      return true;
    });
    const result = await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models: [{ id: "good", kind: "llm", name: "Good" }, { id: "bad", kind: "llm", name: "Bad" }],
      testFirst: false,
      deps: { probe: vi.fn(probeOk), addModel },
    });
    expect(result.imported).toEqual(["good"]);
    expect(result.failed).toEqual([
      { id: "bad", verdict: "none", reasonCode: "unknown", status: null, accounts: [] },
    ]);
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  it("with testFirst, only imports models whose probe verdict is ok", async () => {
    const addModel = vi.fn(async () => true);
    const probe = vi.fn(async ({ modelId }) =>
      modelId === "bad"
        ? { verdict: "remove", reasonCode: "model_not_found", status: 404, accounts: [{ connectionId: "a1", ok: false, reasonCode: "model_not_found", status: 404 }] }
        : probeOk());

    const result = await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models: [
        { id: "good1", kind: "llm", name: "Good1" },
        { id: "bad", kind: "llm", name: "Bad" },
        { id: "good2", kind: "llm", name: "Good2" },
      ],
      testFirst: true,
      deps: { probe, addModel },
    });

    expect(result.imported.sort()).toEqual(["good1", "good2"]);
    expect(result.failed).toEqual([
      { id: "bad", verdict: "remove", reasonCode: "model_not_found", status: 404, accounts: [{ connectionId: "a1", ok: false, reasonCode: "model_not_found", status: 404 }] },
    ]);
    expect(addModel).toHaveBeenCalledTimes(2);
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({ providerId: "opencode", modelId: "bad", kind: "llm" }));
  });

  it("probes the first model alone as a warm-up before the rest start", async () => {
    const order = [];
    const addModel = vi.fn(async () => true);
    const probe = vi.fn(async ({ modelId }) => {
      order.push(`start:${modelId}`);
      await new Promise((r) => setTimeout(r, 5));
      order.push(`end:${modelId}`);
      return probeOk();
    });

    await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models: [
        { id: "first", kind: "llm", name: "First" },
        { id: "second", kind: "llm", name: "Second" },
        { id: "third", kind: "llm", name: "Third" },
      ],
      testFirst: true,
      deps: { probe, addModel },
    });

    const firstEndIndex = order.indexOf("end:first");
    expect(firstEndIndex).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("start:second")).toBeGreaterThan(firstEndIndex);
    expect(order.indexOf("start:third")).toBeGreaterThan(firstEndIndex);
  });

  it("respects the concurrency bound for the pool after warm-up", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const addModel = vi.fn(async () => true);
    const probe = vi.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight -= 1;
      return probeOk();
    });

    const models = Array.from({ length: 9 }, (_, i) => ({ id: `m${i}`, kind: "llm", name: `M${i}` }));
    await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models,
      testFirst: true,
      concurrency: 3,
      deps: { probe, addModel },
    });

    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it("stores the model's declared kind as the type (probe carries no kind)", async () => {
    const addModel = vi.fn(async () => true);
    const probe = vi.fn(probeOk);

    await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models: [{ id: "m1", kind: "embedding", name: "M1" }],
      testFirst: true,
      deps: { probe, addModel },
    });

    expect(addModel).toHaveBeenCalledWith(
      expect.objectContaining({ providerAlias: "oc", id: "m1", type: "embedding", name: "M1" }),
    );
  });

  it("onlyIfAbsent (auto-import): a model added, disabled or removed while probing is never overwritten or revived", async () => {
    fakes.hasAnyCustomModelTx.mockImplementation((_db, _alias, id) => id === "added-meanwhile");
    fakes.getDisabledTx.mockImplementation(() => ["disabled-meanwhile"]);
    fakes.getRemovedModelsTx.mockImplementation(() => [{ id: "removed-meanwhile", type: "llm" }]);
    const ok = async () => ({ verdict: "ok", reasonCode: null, status: 200, accounts: [] });
    const result = await runImport({
      providerId: "openai",
      storageAlias: "openai",
      models: [
        { id: "added-meanwhile" }, { id: "disabled-meanwhile" }, { id: "removed-meanwhile" }, { id: "fresh" },
      ],
      testFirst: true,
      concurrency: 1,
      leaseOwner: "auto-import:x",
      onlyIfAbsent: true,
      deps: { probe: ok },
    });
    expect(result.imported).toEqual(["fresh"]);
    expect(fakes.addCustomModelTx).toHaveBeenCalledTimes(1);
    expect(fakes.addCustomModelTx.mock.calls[0][1]).toMatchObject({ id: "fresh" });
    expect(result.failed.map((f) => [f.id, f.reasonCode])).toEqual([
      ["added-meanwhile", "already_present"],
      ["disabled-meanwhile", "already_present"],
      ["removed-meanwhile", "already_present"],
    ]);
  });

  it("without onlyIfAbsent (manual import) an existing model is still written", async () => {
    fakes.hasAnyCustomModelTx.mockImplementation(() => true);
    const result = await runImport({
      providerId: "openai", storageAlias: "openai", models: [{ id: "existing" }],
      leaseOwner: "import-manual:x", deps: {},
    });
    expect(result.imported).toEqual(["existing"]);
    expect(fakes.addCustomModelTx).toHaveBeenCalledTimes(1);
  });

  it("passes a per-account lease renewal into the probe; a lost lease stops the batch", async () => {
    const seen = [];
    const probe = async (args) => {
      seen.push(typeof args.beforeAccount);
      const ok = await args.beforeAccount();
      return ok ? { verdict: "ok", status: 200, accounts: [] } : { verdict: "none", reasonCode: "lease_lost", leaseLost: true, accounts: [] };
    };
    let renewals = 0;
    const result = await runImport({
      providerId: "openai", storageAlias: "openai", models: [{ id: "a" }, { id: "b" }, { id: "c" }],
      testFirst: true, concurrency: 1, leaseOwner: "import-manual:x",
      deps: { probe, beforeWrite: async () => { renewals += 1; return renewals < 3; } },
    });
    expect(seen[0]).toBe("function");
    expect(result.imported).toEqual(["a"]);
    expect(result.failed.map((f) => [f.id, f.reasonCode])).toEqual([["b", "lease_lost"]]);
  });

  it("reports a probe throw as failed without the thrown message", async () => {
    const addModel = vi.fn(async () => true);
    const probe = vi.fn(async () => {
      throw new Error("network exploded SECRET");
    });

    const result = await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models: [{ id: "m1", kind: "llm", name: "M1" }],
      testFirst: true,
      deps: { probe, addModel },
    });

    expect(result.imported).toEqual([]);
    expect(result.failed).toEqual([
      { id: "m1", verdict: "none", reasonCode: "unknown", status: null, accounts: [] },
    ]);
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(addModel).not.toHaveBeenCalled();
  });

  it("emits lifecycle events and swallows onEvent exceptions", async () => {
    const addModel = vi.fn(async () => true);
    const probe = vi.fn(probeOk);
    const events = [];
    const onEvent = vi.fn((event) => {
      events.push(event);
      throw new Error("listener blew up");
    });

    const result = await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models: [{ id: "m1", kind: "llm", name: "M1" }],
      testFirst: true,
      onEvent,
      deps: { probe, addModel },
    });

    expect(result.imported).toEqual(["m1"]);
    const types = events.map((e) => e.type);
    expect(types[0]).toBe("start");
    expect(types).toContain("testing");
    expect(types).toContain("tested");
    expect(types).toContain("imported");
    expect(types[types.length - 1]).toBe("done");
  });

  it("exports IMPORT_TEST_CONCURRENCY as 4", () => {
    expect(IMPORT_TEST_CONCURRENCY).toBe(4);
  });

  it("forceKind overrides the stored type in both paths", async () => {
    const addModel = vi.fn(async () => true);
    const probe = vi.fn(probeOk);

    await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models: [{ id: "m1", kind: "embedding", name: "M1" }],
      testFirst: true,
      forceKind: "llm",
      deps: { probe, addModel },
    });
    expect(addModel).toHaveBeenCalledWith(expect.objectContaining({ id: "m1", type: "llm" }));

    await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models: [{ id: "m1", kind: "image", name: "M1" }],
      testFirst: false,
      forceKind: "llm",
      deps: { probe, addModel },
    });
    expect(addModel).toHaveBeenCalledWith(expect.objectContaining({ id: "m1", type: "llm" }));
  });

  it("stops starting new models once the signal is aborted, but still emits done (testFirst)", async () => {
    const controller = new AbortController();
    const addModel = vi.fn(async () => true);
    let calls = 0;
    const probe = vi.fn(async () => {
      calls += 1;
      if (calls === 1) controller.abort();
      return probeOk();
    });

    const models = Array.from({ length: 5 }, (_, i) => ({ id: `m${i}`, kind: "llm", name: `M${i}` }));
    const events = [];
    const result = await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models,
      testFirst: true,
      concurrency: 1,
      signal: controller.signal,
      onEvent: (e) => events.push(e),
      deps: { probe, addModel },
    });

    expect(probe).toHaveBeenCalledTimes(1);
    expect(result.imported).toEqual(["m0"]);
    expect(events[events.length - 1].type).toBe("done");
  });

  it("stops starting new models once aborted before the run begins (no testFirst)", async () => {
    const controller = new AbortController();
    controller.abort();
    const addModel = vi.fn(async () => true);

    const result = await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models: [{ id: "m1", kind: "llm", name: "M1" }, { id: "m2", kind: "llm", name: "M2" }],
      testFirst: false,
      signal: controller.signal,
      deps: { probe: vi.fn(probeOk), addModel },
    });

    expect(addModel).not.toHaveBeenCalled();
    expect(result.imported).toEqual([]);
  });

  it("with testFirst, untestable kinds fail locally without probing", async () => {
    const addModel = vi.fn(async () => true);
    const probe = vi.fn(probeOk);

    const result = await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models: [{ id: "voice-1", kind: "tts", name: "Voice 1" }],
      testFirst: true,
      deps: { probe, addModel },
    });

    expect(probe).not.toHaveBeenCalled();
    expect(addModel).not.toHaveBeenCalled();
    expect(result.imported).toEqual([]);
    expect(result.failed).toEqual([
      { id: "voice-1", verdict: "none", reasonCode: "untestable_kind", status: null, accounts: [] },
    ]);
  });

  it("without testFirst, tts models import normally (no probe involved either way)", async () => {
    const addModel = vi.fn(async () => true);

    const result = await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models: [{ id: "voice-1", kind: "tts", name: "Voice 1" }],
      testFirst: false,
      deps: { probe: vi.fn(probeOk), addModel },
    });

    expect(result.imported).toEqual(["voice-1"]);
    expect(addModel).toHaveBeenCalledWith(expect.objectContaining({ id: "voice-1", type: "tts" }));
  });

  it("onEachModel returning false stops starting new models (lease-loss hook)", async () => {
    const addModel = vi.fn(async () => true);
    const onEachModel = vi.fn(async () => false);
    const result = await runImport({
      providerId: "opencode",
      storageAlias: "oc",
      models: [
        { id: "m1", kind: "llm", name: "M1" },
        { id: "m2", kind: "llm", name: "M2" },
      ],
      testFirst: false,
      deps: { probe: vi.fn(probeOk), addModel, onEachModel },
    });
    expect(onEachModel).toHaveBeenCalledTimes(1);
    expect(result.imported).toEqual(["m1"]);
  });
});

// ---------------------------------------------------------------------------
// rules.js
// ---------------------------------------------------------------------------
describe("import auto rules", () => {
  it("round-trips a saved rule through getImportRule", async () => {
    let stored = { autoModelImportRules: {} };
    fakes.getSettings.mockImplementation(async () => ({ ...stored }));
    fakes.updateSettings.mockImplementation(async (updates) => {
      stored = { ...stored, ...updates };
      return stored;
    });

    expect(await getImportRule("openrouter")).toBeNull();

    const saved = await saveImportRule("openrouter", {
      filters: { onlyNew: false, tiers: ["free"] },
      testFirst: true,
    });

    expect(saved.testFirst).toBe(true);
    expect(saved.filters.onlyNew).toBe(false);
    expect(saved.filters.tiers).toEqual(["free"]);
    expect(typeof saved.updatedAt).toBe("string");

    const fetched = await getImportRule("openrouter");
    expect(fetched).toEqual(saved);

    const all = await listImportRules();
    expect(Object.keys(all)).toEqual(["openrouter"]);
  });

  it("only touches the given provider's key when read-modify-writing", async () => {
    let stored = {
      autoModelImportRules: {
        existing: { filters: {}, testFirst: false, updatedAt: "2020-01-01T00:00:00.000Z" },
      },
    };
    fakes.getSettings.mockImplementation(async () => ({ ...stored }));
    fakes.updateSettings.mockImplementation(async (updates) => {
      stored = { ...stored, ...updates };
      return stored;
    });

    await saveImportRule("new-provider", { filters: {}, testFirst: false });
    const all = await listImportRules();
    expect(Object.keys(all).sort()).toEqual(["existing", "new-provider"]);
    expect(all.existing.updatedAt).toBe("2020-01-01T00:00:00.000Z");
  });

  it("deleteImportRule removes only the targeted provider", async () => {
    let stored = {
      autoModelImportRules: {
        a: { filters: {}, testFirst: false, updatedAt: "x" },
        b: { filters: {}, testFirst: false, updatedAt: "y" },
      },
    };
    fakes.getSettings.mockImplementation(async () => ({ ...stored }));
    fakes.updateSettings.mockImplementation(async (updates) => {
      stored = { ...stored, ...updates };
      return stored;
    });

    await deleteImportRule("a");
    const all = await listImportRules();
    expect(Object.keys(all)).toEqual(["b"]);
  });

  it("getImportRule returns null for prototype-property-shaped ids like 'constructor'", async () => {
    fakes.getSettings.mockResolvedValue({ autoModelImportRules: {} });
    expect(await getImportRule("constructor")).toBeNull();
    expect(await getImportRule("toString")).toBeNull();
    expect(await getImportRule("hasOwnProperty")).toBeNull();
  });

  it("normalizes filters through normalizeImportFilters on save", async () => {
    let stored = { autoModelImportRules: {} };
    fakes.getSettings.mockImplementation(async () => ({ ...stored }));
    fakes.updateSettings.mockImplementation(async (updates) => {
      stored = { ...stored, ...updates };
      return stored;
    });

    const saved = await saveImportRule("p", { filters: { tiers: ["bogus", "free"] }, testFirst: "yes" });
    expect(saved.filters.tiers).toEqual(["free"]);
    expect(saved.testFirst).toBe(false);
  });
});

describe("runImport — provider metadata", () => {
  it("saves the context window and reasoning the provider list reported", async () => {
    const { runImport } = await import("@/lib/modelImport/runImport.js");
    const saveMeta = vi.fn(async () => ({}));
    const addModel = vi.fn(async () => true);
    await runImport({
      storageAlias: "openrouter",
      models: [
        { id: "a", kind: "llm", name: "A", contextLength: 200000, reasoning: true },
        { id: "b", kind: "llm", name: "B", contextLength: null, reasoning: null },
      ],
      deps: { addModel, saveMeta },
    });
    expect(saveMeta).toHaveBeenCalledTimes(1);
    expect(saveMeta).toHaveBeenCalledWith("openrouter", "a", { contextWindow: 200000, reasoning: true, source: "provider" });
  });

  it("does not store a name-based context estimate as provider-reported", async () => {
    const { runImport } = await import("@/lib/modelImport/runImport.js");
    const saveMeta = vi.fn(async () => ({}));
    const addModel = vi.fn(async () => true);
    await runImport({
      storageAlias: "openai-compatible-chat-x",
      models: [
        { id: "a", kind: "llm", name: "A", contextLength: 128000, contextLengthEstimated: true, reasoning: true },
        { id: "b", kind: "llm", name: "B", contextLength: 128000, contextLengthEstimated: true, reasoning: null },
      ],
      deps: { addModel, saveMeta },
    });
    expect(saveMeta).toHaveBeenCalledTimes(1);
    expect(saveMeta).toHaveBeenCalledWith("openai-compatible-chat-x", "a", { contextWindow: null, reasoning: true, source: "provider" });
  });

  it("tx path (leaseOwner, real db write) skips an estimated context too", async () => {
    const { runImport } = await import("@/lib/modelImport/runImport.js");
    const { setModelMetaTx } = await import("@/lib/db/index.js");
    setModelMetaTx.mockClear();
    await runImport({
      providerId: "openai-compatible-chat-x",
      storageAlias: "openai-compatible-chat-x",
      leaseOwner: "import-auto:test",
      models: [
        { id: "a", kind: "llm", name: "A", contextLength: 128000, contextLengthEstimated: true, reasoning: true },
        { id: "b", kind: "llm", name: "B", contextLength: 1048576, reasoning: null },
      ],
    });
    expect(setModelMetaTx).toHaveBeenCalledTimes(2);
    expect(setModelMetaTx).toHaveBeenCalledWith(expect.anything(), "openai-compatible-chat-x", "a", { contextWindow: null, reasoning: true, source: "provider" });
    expect(setModelMetaTx).toHaveBeenCalledWith(expect.anything(), "openai-compatible-chat-x", "b", { contextWindow: 1048576, reasoning: null, source: "provider" });
  });
});

