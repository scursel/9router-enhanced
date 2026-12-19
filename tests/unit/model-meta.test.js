import { describe, it, expect, vi } from "vitest";

describe("responseShowsReasoning", async () => {
  const { responseShowsReasoning } = await import("@/lib/modelMeta/detect.js");
  it("sees reasoning text, reasoning details, thinking parts or counted reasoning tokens", () => {
    expect(responseShowsReasoning({ choices: [{ message: { content: "391", reasoning_content: "17*23..." } }] })).toBe(true);
    expect(responseShowsReasoning({ choices: [{ message: { content: "391", reasoning: "17*20=340..." } }] })).toBe(true);
    expect(responseShowsReasoning({ choices: [{ message: { content: [{ type: "thinking", thinking: "x" }] } }] })).toBe(true);
    expect(responseShowsReasoning({ choices: [{ message: { content: "391" } }], usage: { completion_tokens_details: { reasoning_tokens: 12 } } })).toBe(true);
    expect(responseShowsReasoning({ choices: [{ message: { content: "391" } }], usage: { completion_tokens_details: { reasoning_tokens: 0 } } })).toBe(false);
  });
});

describe("probeReasoning", async () => {
  const { probeReasoning } = await import("@/lib/modelMeta/detect.js");
  const res = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  const opts = (fetchImpl) => ({ fetchImpl, baseUrl: "http://x", headers: {} });

  it("reasoning present → true; absent → false", async () => {
    expect((await probeReasoning("p/m", opts(async () => res(200, { choices: [{ message: { reasoning_content: "hm", content: "391" } }] })))).reasoning).toBe(true);
    expect((await probeReasoning("p/m", opts(async () => res(200, { choices: [{ message: { content: "391" } }] })))).reasoning).toBe(false);
  });

  it("a model that rejects the reasoning parameter is 'no reasoning' once a plain call works", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(res(400, { error: { message: "Unrecognized request argument: reasoning_effort" } }))
      .mockResolvedValueOnce(res(200, { choices: [{ message: { content: "391" } }] }));
    const r = await probeReasoning("p/m", opts(fetchImpl));
    expect(r.reasoning).toBe(false);
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body).reasoning_effort).toBeUndefined();
  });

  it("an outage is unknown (null), never 'no reasoning'", async () => {
    const r = await probeReasoning("p/m", opts(async () => res(503, { error: { message: "overloaded" } })));
    expect(r.reasoning).toBeNull();
    expect(r.error).toContain("overloaded");
    expect((await probeReasoning("p/m", opts(async () => { throw new Error("ECONNRESET"); }))).reasoning).toBeNull();
  });
});

describe("detectModelMeta", async () => {
  const { detectModelMeta } = await import("@/lib/modelMeta/detect.js");
  const getModelMetaFor = async () => null;

  it("context from the provider list, reasoning from the probe (tested wins over the list)", async () => {
    const save = vi.fn(async (_, __, { contextWindow }) => ({ contextWindow, contextSource: "provider" }));
    const out = await detectModelMeta({
      providerId: "openrouter", modelId: "m1",
      deps: {
        getModelMetaFor,
        listImportCandidates: async () => ({ source: "connection", candidates: [{ id: "m1", contextLength: 262144, reasoning: false }] }),
        probeReasoning: async () => ({ reasoning: true, status: 200, error: null }),
        setModelMeta: save,
      },
    });
    expect(out).toMatchObject({ contextWindow: 262144, contextSource: "provider", reasoning: true, reasoningSource: "tested", listed: true });
    expect(save).toHaveBeenCalledWith("openrouter", "m1", { contextWindow: 262144, source: "provider" }, { contextBefore: null });
    expect(save).toHaveBeenCalledWith("openrouter", "m1", { reasoning: true, source: "tested" });
  });

  it("falls back to the list's reasoning when the probe cannot tell, stores nothing unknown", async () => {
    const save = vi.fn(async () => ({}));
    const out = await detectModelMeta({
      providerId: "openrouter", modelId: "m2",
      deps: {
        getModelMetaFor,
        listImportCandidates: async () => ({ source: "connection", candidates: [{ id: "m2", contextLength: null, reasoning: true }] }),
        probeReasoning: async () => ({ reasoning: null, status: 503, error: "down" }),
        setModelMeta: save,
        clearModelMetaContext: vi.fn(),
      },
    });
    expect(out.reasoning).toBe(true);
    expect(out.reasoningSource).toBe("provider");
    expect(out.contextWindow).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("never stores a name-based context estimate as a provider fact", async () => {
    const save = vi.fn(async () => ({}));
    const out = await detectModelMeta({
      providerId: "openai-compatible-chat-x", modelId: "m3",
      deps: {
        getModelMetaFor,
        listImportCandidates: async () => ({ source: "connection", candidates: [{ id: "m3", contextLength: 128000, contextLengthEstimated: true, reasoning: null }] }),
        probeReasoning: async () => ({ reasoning: true, status: 200, error: null }),
        setModelMeta: save,
        clearModelMetaContext: vi.fn(),
      },
    });
    expect(out.contextWindow).toBeNull();
    expect(out.contextSource).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith("openai-compatible-chat-x", "m3", { reasoning: true, source: "tested" });
  });

  it("clears a stored provider context the current listing no longer confirms", async () => {
    const clear = vi.fn(async () => ({}));
    await detectModelMeta({
      providerId: "openai-compatible-chat-x", modelId: "m4",
      deps: {
        getModelMetaFor: async () => ({ contextWindow: 128000, contextSource: "provider" }),
        listImportCandidates: async () => ({ source: "connection", candidates: [{ id: "m4", contextLength: 128000, contextLengthEstimated: true }] }),
        probeReasoning: async () => ({ reasoning: true, status: 200, error: null }),
        setModelMeta: vi.fn(async () => ({})),
        clearModelMetaContext: clear,
      },
    });
    expect(clear).toHaveBeenCalledWith("openai-compatible-chat-x", "m4", {
      source: "provider",
      contextBefore: { contextWindow: 128000, contextSource: "provider" },
    });
  });

  it("leaves stored context alone when the listing could not be read", async () => {
    const clear = vi.fn(async () => ({}));
    await detectModelMeta({
      providerId: "openai-compatible-chat-x", modelId: "m5",
      deps: {
        getModelMetaFor,
        listImportCandidates: async () => { throw new Error("down"); },
        probeReasoning: async () => ({ reasoning: true, status: 200, error: null }),
        setModelMeta: vi.fn(async () => ({})),
        clearModelMetaContext: clear,
      },
    });
    expect(clear).not.toHaveBeenCalled();
  });

  it.each([
    { source: "connection", warningCode: "discovery_http_error", hit: {} },
    { source: "catalog", hit: { contextLength: 128000 } },
    { source: "connection", hit: { listingIncomplete: true, contextLength: 128000 } },
  ])("ignores listing metadata from $source with $hit", async ({ hit, ...listing }) => {
    const save = vi.fn();
    const clear = vi.fn();
    const out = await detectModelMeta({
      providerId: "openrouter", modelId: "m6",
      deps: {
        getModelMetaFor,
        listImportCandidates: async () => ({ ...listing, candidates: [{ id: "m6", ...hit }] }),
        probeReasoning: async () => ({ reasoning: true }),
        setModelMeta: save,
        clearModelMetaContext: clear,
      },
    });
    expect(out).toMatchObject({ listed: true, contextWindow: null, reasoning: true });
    expect(save).toHaveBeenCalledExactlyOnceWith("openrouter", "m6", { reasoning: true, source: "tested" });
    expect(clear).not.toHaveBeenCalled();
  });
});

describe("modelMetaRepo (temp DATA_DIR)", async () => {
  const repo = await import("@/lib/db/repos/modelMetaRepo.js");
  const { detectModelMeta } = await import("@/lib/modelMeta/detect.js");
  const providerId = "openai-compatible-test-meta";

  it("merges facts and keeps the other field", async () => {
    await repo.setModelMeta("tp", "mm", { contextWindow: 128000, source: "provider" });
    await repo.setModelMeta("tp", "mm", { reasoning: true, source: "tested" });
    const m = await repo.getModelMetaFor("tp", "mm");
    expect(m).toMatchObject({ contextWindow: 128000, contextSource: "provider", reasoning: true, reasoningSource: "tested" });
    await repo.setModelMeta("tp", "mm", { contextWindow: null, reasoning: undefined, source: "tested" });
    expect((await repo.getModelMetaFor("tp", "mm")).contextWindow).toBe(128000);
  });

  it("clears only a context recorded from the given source, keeping reasoning", async () => {
    await repo.setModelMeta("tp", "clr", { contextWindow: 128000, source: "provider" });
    await repo.setModelMeta("tp", "clr", { reasoning: true, source: "tested" });
    await repo.clearModelMetaContext("tp", "clr", { source: "tested" });
    expect((await repo.getModelMetaFor("tp", "clr")).contextWindow).toBe(128000);

    await repo.clearModelMetaContext("tp", "clr", { source: "provider" });
    const m = await repo.getModelMetaFor("tp", "clr");
    expect(m.contextWindow).toBeUndefined();
    expect(m.contextSource).toBeUndefined();
    expect(m).toMatchObject({ reasoning: true, reasoningSource: "tested" });
  });

  it("a clear racing a concurrent write never drops the fresh write", async () => {
    await repo.setModelMeta("tp", "race", { contextWindow: 128000, source: "provider" });
    // An import records a fresh, listed context while Detect clears: the clear
    // must not write back a record derived from the read it made before that write.
    await Promise.all([
      repo.setModelMeta("tp", "race", { contextWindow: 1048576, reasoning: true, source: "provider" }),
      repo.clearModelMetaContext("tp", "race", { source: "provider" }),
    ]);
    const m = await repo.getModelMetaFor("tp", "race");
    // Whichever ran first, the import's reasoning must survive; and the
    // context is either the fresh one or cleared, never resurrected stale.
    expect(m.reasoning).toBe(true);
    expect([1048576, undefined]).toContain(m.contextWindow);
  });

  it("keeps both facts when context and reasoning are merged concurrently", async () => {
    const modelId = "concurrent-merge";
    await Promise.all([
      repo.setModelMeta(providerId, modelId, { contextWindow: 1048576, source: "provider" }),
      repo.setModelMeta(providerId, modelId, { reasoning: true, source: "tested" }),
    ]);
    expect(await repo.getModelMetaFor(providerId, modelId)).toMatchObject({
      contextWindow: 1048576,
      contextSource: "provider",
      reasoning: true,
      reasoningSource: "tested",
    });
  });

  it.each([null, 64000])("keeps an import's newer context when the listing reports %s", async (contextLength) => {
    const modelId = `concurrent-list-${contextLength}`;
    await repo.setModelMeta(providerId, modelId, { contextWindow: 128000, source: "provider" });
    const result = await detectModelMeta({
      providerId, modelId,
      deps: {
        listImportCandidates: async () => {
          await repo.setModelMeta(providerId, modelId, { contextWindow: 1048576, source: "provider" });
          return { source: "connection", candidates: [{ id: modelId, contextLength }] };
        },
        probeReasoning: async () => ({ reasoning: true }),
      },
    });
    expect(await repo.getModelMetaFor(providerId, modelId)).toMatchObject({
      contextWindow: 1048576, reasoning: true, reasoningSource: "tested",
    });
    expect(result.contextWindow).toBeNull();
  });

  it.each([128000, 1048576])("keeps context %i confirmed while Detect was probing", async (contextWindow) => {
    const modelId = `concurrent-probe-${contextWindow}`;
    await repo.setModelMeta(providerId, modelId, { contextWindow: 128000, source: "provider" });
    await detectModelMeta({
      providerId, modelId,
      deps: {
        listImportCandidates: async () => ({ source: "connection", candidates: [{ id: modelId }] }),
        probeReasoning: async () => {
          await repo.setModelMeta(providerId, modelId, { contextWindow, source: "provider" });
          return { reasoning: true };
        },
      },
    });
    expect(await repo.getModelMetaFor(providerId, modelId)).toMatchObject({
      contextWindow, reasoning: true, reasoningSource: "tested",
    });
  });

  it.each(["provider", "tested"])("handles a missing live window for legacy context source %s", async (source) => {
    const { makeKv } = await import("@/lib/db/helpers/kvStore.js");
    const modelId = `legacy-context-${source}`;
    await makeKv("modelMeta").set(`${providerId}|${modelId}`, { contextWindow: 128000, contextSource: source });
    await detectModelMeta({
      providerId, modelId,
      deps: {
        listImportCandidates: async () => ({ source: "connection", candidates: [{ id: modelId }] }),
        probeReasoning: async () => {
          await repo.setModelMeta(providerId, modelId, { reasoning: true, source: "tested" });
          return { reasoning: null };
        },
      },
    });
    const meta = await repo.getModelMetaFor(providerId, modelId);
    expect(meta.contextWindow).toBe(source === "provider" ? undefined : 128000);
    expect(meta.reasoning).toBe(true);
  });

  it("accepts a positive listing after a concurrent Detect cleared the same revision", async () => {
    const id = "overlap";
    const contextBefore = await repo.setModelMeta(providerId, id, { contextWindow: 128000, source: "provider" });
    await repo.clearModelMetaContext(providerId, id, { source: "provider", contextBefore });
    const stored = await repo.setModelMeta(providerId, id, { contextWindow: 8192, source: "provider" }, { contextBefore });
    expect(stored.contextWindow).toBe(8192);
  });

  it("protects a tested context against a later import", async () => {
    const id = "tested-context";
    await repo.setModelMeta(providerId, id, { contextWindow: 8192, source: "tested" });
    const stored = await repo.setModelMeta(providerId, id, { contextWindow: 1048576, source: "provider" });
    expect(stored).toMatchObject({ contextWindow: 8192, contextSource: "tested" });
  });

  it("preserves a legacy context timestamp when only reasoning is refreshed", async () => {
    const { makeKv } = await import("@/lib/db/helpers/kvStore.js");
    const id = "legacy-dates";
    const checkedAt = "2022-01-01T00:00:00Z";
    await makeKv("modelMeta").set(`${providerId}|${id}`, { contextWindow: 8192, contextSource: "provider", checkedAt });
    const stored = await repo.setModelMeta(providerId, id, { reasoning: true, source: "tested" });
    expect(stored.contextCheckedAt).toBe(checkedAt);
    expect(stored.reasoningCheckedAt).toBe(stored.checkedAt);
  });
});
