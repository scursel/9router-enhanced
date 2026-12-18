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
  it("context from the provider list, reasoning from the probe (tested wins over the list)", async () => {
    const save = vi.fn(async () => ({}));
    const out = await detectModelMeta({
      providerId: "openrouter", modelId: "m1",
      deps: {
        listImportCandidates: async () => ({ candidates: [{ id: "m1", contextLength: 262144, reasoning: false }] }),
        probeReasoning: async () => ({ reasoning: true, status: 200, error: null }),
        setModelMeta: save,
      },
    });
    expect(out).toMatchObject({ contextWindow: 262144, contextSource: "provider", reasoning: true, reasoningSource: "tested", listed: true });
    expect(save).toHaveBeenCalledWith("openrouter", "m1", { contextWindow: 262144, source: "provider" });
    expect(save).toHaveBeenCalledWith("openrouter", "m1", { reasoning: true, source: "tested" });
  });

  it("falls back to the list's reasoning when the probe cannot tell, stores nothing unknown", async () => {
    const save = vi.fn(async () => ({}));
    const out = await detectModelMeta({
      providerId: "openrouter", modelId: "m2",
      deps: {
        listImportCandidates: async () => ({ candidates: [{ id: "m2", contextLength: null, reasoning: true }] }),
        probeReasoning: async () => ({ reasoning: null, status: 503, error: "down" }),
        setModelMeta: save,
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
        listImportCandidates: async () => ({ candidates: [{ id: "m3", contextLength: 128000, contextLengthEstimated: true, reasoning: null }] }),
        probeReasoning: async () => ({ reasoning: true, status: 200, error: null }),
        setModelMeta: save,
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
        listImportCandidates: async () => ({ candidates: [{ id: "m4", contextLength: 128000, contextLengthEstimated: true }] }),
        probeReasoning: async () => ({ reasoning: true, status: 200, error: null }),
        setModelMeta: vi.fn(async () => ({})),
        clearModelMetaContext: clear,
      },
    });
    expect(clear).toHaveBeenCalledWith("openai-compatible-chat-x", "m4", { source: "provider" });
  });

  it("leaves stored context alone when the listing could not be read", async () => {
    const clear = vi.fn(async () => ({}));
    await detectModelMeta({
      providerId: "openai-compatible-chat-x", modelId: "m5",
      deps: {
        listImportCandidates: async () => { throw new Error("down"); },
        probeReasoning: async () => ({ reasoning: true, status: 200, error: null }),
        setModelMeta: vi.fn(async () => ({})),
        clearModelMetaContext: clear,
      },
    });
    expect(clear).not.toHaveBeenCalled();
  });
});

describe("modelMetaRepo (temp DATA_DIR)", async () => {
  it("merges facts and keeps the other field", async () => {
    const repo = await import("@/lib/db/repos/modelMetaRepo.js");
    await repo.setModelMeta("tp", "mm", { contextWindow: 128000, source: "provider" });
    await repo.setModelMeta("tp", "mm", { reasoning: true, source: "tested" });
    const m = await repo.getModelMetaFor("tp", "mm");
    expect(m).toMatchObject({ contextWindow: 128000, contextSource: "provider", reasoning: true, reasoningSource: "tested" });
    await repo.setModelMeta("tp", "mm", { contextWindow: null, reasoning: undefined, source: "tested" });
    expect((await repo.getModelMetaFor("tp", "mm")).contextWindow).toBe(128000);
  });

  it("clears only a context recorded from the given source, keeping reasoning", async () => {
    const repo = await import("@/lib/db/repos/modelMetaRepo.js");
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
    const repo = await import("@/lib/db/repos/modelMetaRepo.js");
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
});
