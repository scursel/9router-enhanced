// Sweep orchestrator — REVIEW-ONLY (audit round 5): sequential probing,
// warm-up/streak/suspicious breakers, lease renewal, cancellation, and the
// "needs your review" list. The sweep never removes or disables anything:
// apply is only ever called with an empty action list (to persist the
// review list in the lease-checked transaction).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
const h = vi.hoisted(() => ({ liveModels: [] }));

vi.mock("@/lib/modelImport/candidates.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fetchLiveModels: async () => { h.liveFetchCalls = (h.liveFetchCalls || 0) + 1; return ({ models: h.liveModels, connectionId: "c-live", source: "connection" }); },
  };
});

let tempDir;
let db;
let runModelHealthSweep;
let listModelsToTest;
let realApplySweepActions;

const PROVIDER = "sweep-test-provider";
const ALIAS = "sweep-test-provider"; // resolveStorageAlias identity for unknown ids

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-mh-sweep-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  ({ runModelHealthSweep } = await import("@/lib/modelHealth/sweep.js"));
  ({ listModelsToTest } = await import("@/lib/modelHealth/models.js"));
  ({ applySweepActions: realApplySweepActions } = await import("@/lib/modelHealth/apply.js"));
  await db.initDb();
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

// Fake clock: sleep advances now; probe calls record their start time.
function makeDeps(over = {}) {
  const state = {
    nowMs: new Date(2026, 11, 16, 10, 0, 0).getTime(), // local 2026-12-16 10:00
    sleeps: [],
    probeCalls: [],
    applyCalls: [],
  };
  const deps = {
    now: () => state.nowMs,
    sleep: async (ms) => { state.sleeps.push(ms); state.nowMs += ms; },
    hasUsableAccount: async () => true,
    listModelsToTest: async () => ({ storageAlias: ALIAS, models: over.models }),
    probeModelAllAccounts: async (args) => {
      state.probeCalls.push({ ...args, at: state.nowMs });
      return over.probeImpl(args);
    },
    applySweepActions: async (args) => {
      state.applyCalls.push(args);
      if (over.applyImpl) return over.applyImpl(args);
      return realApplySweepActions(args);
    },
    ...over.extraDeps,
  };
  return { state, deps };
}

const manualModels = (ids) => ids.map((id) => ({ id, type: "llm", kind: "llm", source: "builtin" }));
const verdictOk = () => ({ verdict: "ok", reasonCode: null, status: 200, accounts: [{ connectionId: "a1", ok: true, status: 200 }] });
const verdictRemove = () => ({ verdict: "remove", reasonCode: "model_not_found", status: 404, accounts: [{ connectionId: "a1", ok: false, reasonCode: "model_not_found", status: 404 }] });
const verdictNoneAccount = () => ({ verdict: "none", reasonCode: "quota", status: 429, vetoedBy: "account", accounts: [{ connectionId: "a1", ok: false, reasonCode: "quota", status: 429 }] });
const verdictNoneTransient = () => ({ verdict: "none", reasonCode: "upstream_5xx", status: 503, vetoedBy: "transient", accounts: [] });

beforeEach(async () => {
  for (const m of await db.getCustomModels()) await db.deleteCustomModel({ providerAlias: m.providerAlias, id: m.id, type: m.type || "llm" });
  await db.clearRemovedModels(ALIAS, null);
  await db.setSuspects(ALIAS, {});
  await db.setReviewEntries(ALIAS, []);
  await db.enableModels(ALIAS, null);
  h.liveModels = [];
});

const verdictReview = (reasonCode = "possibly_discontinued", status = 404) => ({ verdict: "review", reasonCode, status, accounts: [{ connectionId: "a1", ok: false, reasonCode, status }] });
const verdictDisable = () => ({ verdict: "disable", reasonCode: "not_in_plan", status: 403, accounts: [{ connectionId: "a1", ok: false, reasonCode: "not_in_plan", status: 403 }] });

const expectNoActions = (state) => {
  for (const call of state.applyCalls) expect(call.actions || []).toEqual([]);
};

describe("never destructive", () => {
  it("review verdict → listed and persisted; apply receives no actions", async () => {
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "m2"]),
      probeImpl: (args) => (args.modelId === "m1" ? verdictReview() : verdictOk()),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("applied");
    expect(result.review).toMatchObject([{ id: "m1", type: "llm", reasonCode: "possibly_discontinued", status: 404 }]);
    expect(result.removed).toEqual([]);
    expect(result.disabled).toEqual([]);
    expect(state.applyCalls).toHaveLength(1);
    expectNoActions(state);
    expect(await db.getReviewEntries(ALIAS)).toMatchObject([{ id: "m1", type: "llm", reasonCode: "possibly_discontinued" }]);
  });

  it("legacy remove/disable probe verdicts are downgraded to review, never applied", async () => {
    const { state, deps } = makeDeps({
      models: manualModels(["gone", "plan", "fine"]),
      probeImpl: (args) => (args.modelId === "gone" ? verdictRemove() : args.modelId === "plan" ? verdictDisable() : verdictOk()),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expectNoActions(state);
    expect(result.review).toMatchObject([
      { id: "gone", reasonCode: "possibly_discontinued" },
      { id: "plan", reasonCode: "possibly_not_in_plan" },
    ]);
    expect(await db.getDisabledByProvider(ALIAS)).toEqual([]);
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
  });

  it("single pass: no confirmation wait, each model probed once", async () => {
    const { state, deps } = makeDeps({
      models: manualModels(["a", "b", "c"]),
      probeImpl: (args) => (args.modelId === "b" ? verdictReview() : verdictOk()),
    });
    await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(state.probeCalls.map((c) => c.modelId)).toEqual(["a", "b", "c"]);
    expect(state.sleeps.every((ms) => ms < 60000)).toBe(true);
  });

  it("daily: still only lists — even on later days the entry is never applied", async () => {
    const { state, deps } = makeDeps({ models: manualModels(["m1", "ok1"]), probeImpl: (a) => (a.modelId === "m1" ? verdictReview() : verdictOk()) });
    await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps });
    state.nowMs += 2 * 24 * 3600_000;
    await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps });
    expectNoActions(state);
    expect(await db.getReviewEntries(ALIAS)).toMatchObject([{ id: "m1" }]);
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
  });

  it("review entries carry the generation snapshotted before probing", async () => {
    const { deps } = makeDeps({ models: manualModels(["m1"]), probeImpl: () => verdictReview() });
    deps.listModelsToTest = async () => ({ storageAlias: ALIAS, models: manualModels(["m1"]), generations: { m1: 7 } });
    await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(await db.getReviewEntries(ALIAS)).toMatchObject([{ id: "m1", generation: 7 }]);
  });
});

describe("review list merge", () => {
  it("daily preserves pending entries for models that pass today; manual supersedes them", async () => {
    await db.setReviewEntries(ALIAS, [{ id: "m1", type: "llm", reasonCode: "possibly_discontinued", status: 404, at: "2026-12-15T10:00:00.000Z" }]);
    const daily = makeDeps({ models: manualModels(["warm", "m1"]), probeImpl: () => verdictOk() });
    await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps: daily.deps });
    expect((await db.getReviewEntries(ALIAS)).map((e) => e.id)).toEqual(["m1"]);

    const manual = makeDeps({ models: manualModels(["warm", "m1"]), probeImpl: () => verdictOk() });
    await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps: manual.deps });
    expect(await db.getReviewEntries(ALIAS)).toEqual([]);
  });

  it("entries are keyed by (id, type): flagging the llm type leaves the embedding type alone", async () => {
    const models = [
      { id: "dual", type: "llm", kind: "llm", source: "builtin" },
      { id: "dual", type: "embedding", kind: "embedding", source: "builtin" },
    ];
    const { state, deps } = makeDeps({ models, probeImpl: (a) => (a.kind === "llm" ? verdictReview() : verdictOk()) });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expectNoActions(state);
    expect(result.review).toMatchObject([{ id: "dual", type: "llm" }]);
    expect(await db.getReviewEntries(ALIAS)).toMatchObject([{ id: "dual", type: "llm" }]);
  });
});

describe("review write merges into the list as stored at write time", () => {
  it("a decision committed while the sweep was probing is not undone by the sweep's write", async () => {
    await db.setReviewEntries(ALIAS, [
      { id: "decided-1", type: "llm", reasonCode: "possibly_discontinued", status: 404, at: "2026-12-15T10:00:00.000Z" },
    ]);
    const { deps } = makeDeps({
      models: manualModels(["m1"]),
      probeImpl: async () => {
        // The user decides on decided-1 (another lease key sharing the
        // storage) while this sweep is probing.
        await db.setReviewEntries(ALIAS, []);
        return verdictReview();
      },
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps });
    expect(result.status).toBe("applied");
    expect((await db.getReviewEntries(ALIAS)).map((e) => e.id)).toEqual(["m1"]);
    expect(result.reviewPending).toBe(1);
  });
});

describe("breakers write nothing", () => {
  it("quota on the first probe → aborted on warm-up, apply never called", async () => {
    const { state, deps } = makeDeps({ models: manualModels(["m1", "m2", "m3"]), probeImpl: () => verdictNoneAccount() });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("aborted");
    expect(state.applyCalls).toEqual([]);
  });

  it("warm-up transient → aborted", async () => {
    const { state, deps } = makeDeps({ models: manualModels(["m1", "m2"]), probeImpl: () => verdictNoneTransient() });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("aborted");
    expect(state.applyCalls).toEqual([]);
  });

  it("3 consecutive account vetoes after a healthy first model → aborted", async () => {
    let n = 0;
    const { state, deps } = makeDeps({
      models: manualModels(["ok", "a", "b", "c", "d"]),
      probeImpl: () => (n++ === 0 ? verdictOk() : verdictNoneAccount()),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("aborted");
    expect(state.probeCalls).toHaveLength(4);
    expect(state.applyCalls).toEqual([]);
  });

  it(">80% of ≥5 tested flagged → suspicious, nothing listed", async () => {
    const { state, deps } = makeDeps({
      models: manualModels(["ok", "b1", "b2", "b3", "b4", "b5"]),
      probeImpl: (a) => (a.modelId === "ok" ? verdictOk() : verdictReview()),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("suspicious");
    expect(result.review).toEqual([]);
    expect(state.applyCalls).toEqual([]);
    expect(await db.getReviewEntries(ALIAS)).toEqual([]);
  });

  it("no usable account → no_accounts, nothing probed", async () => {
    const { state, deps } = makeDeps({ models: manualModels(["m1"]), probeImpl: () => verdictOk() });
    deps.hasUsableAccount = async () => false;
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("no_accounts");
    expect(state.probeCalls).toEqual([]);
  });
});

describe("lease, cancellation, untestable kinds", () => {
  it("renew returns false mid-run → lease_lost, nothing written", async () => {
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "m2"]),
      probeImpl: () => verdictReview(),
      extraDeps: { renewProviderLease: async () => false },
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", leaseOwner: "owner-x", deps });
    expect(result.status).toBe("lease_lost");
    expect(state.applyCalls).toEqual([]);
  });

  it("the sweep hands the probe a lease renewal for every account; a lease lost mid-model → lease_lost, nothing written", async () => {
    let renewals = 0;
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "m2"]),
      probeImpl: async (args) => {
        expect(typeof args.beforeAccount).toBe("function");
        // Two accounts: the second renewal fails (lease stolen mid-model).
        for (let i = 0; i < 2; i += 1) {
          if (!(await args.beforeAccount())) return { verdict: "none", reasonCode: "lease_lost", status: null, leaseLost: true, accounts: [] };
        }
        return verdictReview();
      },
      extraDeps: { renewProviderLease: async () => { renewals += 1; return renewals < 2; } },
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", leaseOwner: "owner-x", deps });
    expect(result.status).toBe("lease_lost");
    expect(result.review).toEqual([]);
    expect(state.applyCalls).toEqual([]);
    expect(await db.getReviewEntries(ALIAS)).toEqual([]);
  });

  it("aborted after a flagged model → the result shows no unsaved suggestions", async () => {
    let n = 0;
    const { state, deps } = makeDeps({
      models: manualModels(["ok", "flag", "a", "b", "c"]),
      probeImpl: () => {
        n += 1;
        if (n === 1) return verdictOk();
        if (n === 2) return verdictReview();
        return verdictNoneAccount();
      },
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("aborted");
    expect(result.review).toEqual([]);
    expect(state.applyCalls).toEqual([]);
    expect(await db.getReviewEntries(ALIAS)).toEqual([]);
  });

  it("already-aborted signal → cancelled before anything is probed", async () => {
    const controller = new AbortController();
    controller.abort();
    const { state, deps } = makeDeps({ models: manualModels(["m1"]), probeImpl: () => verdictReview() });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", signal: controller.signal, deps });
    expect(result.status).toBe("cancelled");
    expect(state.probeCalls).toEqual([]);
    expect(state.applyCalls).toEqual([]);
  });

  it("abort during the last probe → cancelled, review list not written", async () => {
    const controller = new AbortController();
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "m2"]),
      probeImpl: (a) => {
        if (a.modelId === "m2") controller.abort();
        return verdictReview();
      },
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", signal: controller.signal, deps });
    expect(result.status).toBe("cancelled");
    expect(state.applyCalls).toEqual([]);
    expect(await db.getReviewEntries(ALIAS)).toEqual([]);
  });

  it("abort inside apply (real apply) → cancelled, nothing written", async () => {
    const controller = new AbortController();
    const { deps } = makeDeps({
      models: manualModels(["m1"]),
      probeImpl: () => verdictReview(),
      applyImpl: async (args) => { controller.abort(); return realApplySweepActions(args); },
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", signal: controller.signal, deps });
    expect(result.status).toBe("cancelled");
    expect(await db.getReviewEntries(ALIAS)).toEqual([]);
  });

  it("untestable kinds are never probed and are reported with their type", async () => {
    const models = [
      { id: "img-1", type: "image", kind: "image", source: "builtin" },
      { id: "m1", type: "llm", kind: "llm", source: "builtin" },
    ];
    const { state, deps } = makeDeps({ models, probeImpl: () => verdictOk() });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(state.probeCalls.map((c) => c.modelId)).toEqual(["m1"]);
    expect(result.untestable).toEqual([{ id: "img-1", type: "image" }]);
  });

  it("lease already held by someone else (internal acquire) → busy", async () => {
    const owner = "someone-else";
    await db.acquireProviderLease(PROVIDER, owner, 60_000);
    try {
      const { state, deps } = makeDeps({ models: manualModels(["m1"]), probeImpl: () => verdictOk() });
      const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
      expect(result.status).toBe("busy");
      expect(state.probeCalls).toEqual([]);
    } finally {
      await db.releaseProviderLease(PROVIDER, owner);
    }
  });

  it("events carry type/verdict/status; listener errors are swallowed", async () => {
    const events = [];
    const { deps } = makeDeps({ models: manualModels(["m1"]), probeImpl: () => verdictReview() });
    await runModelHealthSweep({
      providerId: PROVIDER, mode: "manual", deps,
      onEvent: (e) => { events.push(e); throw new Error("listener boom"); },
    });
    expect(events.find((e) => e.type === "tested")).toMatchObject({ id: "m1", modelType: "llm", verdict: "review", status: 404 });
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });
});

describe("listModelsToTest", () => {
  it("never reads the live catalog: only the user's own models (custom + builtin) are tested; disabled excluded", async () => {
    h.liveModels = [{ id: "live-only-1" }, { id: "custom-1" }];
    h.liveFetchCalls = 0;
    await db.addCustomModel({ providerAlias: "zd", id: "custom-1", type: "llm" });
    await db.addCustomModel({ providerAlias: "zd", id: "disabled-1", type: "llm" });
    await db.disableModels("zd", ["disabled-1"]);
    const { storageAlias, models } = await listModelsToTest("zed");
    expect(storageAlias).toBe("zd"); // zed's storage alias
    expect(models.find((m) => m.id === "live-only-1")).toBeUndefined();
    expect(models.find((m) => m.id === "disabled-1")).toBeUndefined();
    expect(models.find((m) => m.id === "custom-1")).toMatchObject({ source: "custom" });
    expect(models.every((m) => m.source !== "live")).toBe(true);
    expect(h.liveFetchCalls).toBe(0);
    await db.enableModels("zd", ["disabled-1"]);
  });

  it("two custom types with the same id keep separate identities (neither shadowed)", async () => {
    await db.addCustomModel({ providerAlias: "zd", id: "dual-1", type: "llm" });
    await db.addCustomModel({ providerAlias: "zd", id: "dual-1", type: "embedding" });
    const { models } = await listModelsToTest("zed");
    const dual = models.filter((m) => m.id === "dual-1");
    expect(dual).toHaveLength(2);
    expect(dual.map((m) => m.type).sort()).toEqual(["embedding", "llm"]);
    for (const entry of dual) {
      expect(entry.source).toBe("custom");
      expect(entry.shadowedSources || []).not.toContain("custom");
    }
    expect(dual.find((m) => m.type === "embedding").kind).toBe("embedding");
  });
});

