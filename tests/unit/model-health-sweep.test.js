// Task 9 — sweep orchestrator: sequential probing, warm-up/streak/suspicious
// breakers, manual two-pass confirmation (≥60s gap) and daily suspect
// confirmation (earlier local day), lease renewal, atomic apply at the end.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { classifyProbeFailure } from "@/lib/modelHealth/classify.js";

const originalDataDir = process.env.DATA_DIR;
const h = vi.hoisted(() => ({ liveModels: [] }));

vi.mock("@/lib/modelImport/candidates.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fetchLiveModels: async () => ({ models: h.liveModels, connectionId: "c-live", source: "connection" }),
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

describe("Review Focus #1: quota-only account aborts, nothing applied", () => {
  it("every probe none/account → aborted on warm-up, apply never called", async () => {
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "m2", "m3"]),
      probeImpl: () => verdictNoneAccount(),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("aborted");
    expect(result.abortReason).toBe("quota");
    expect(state.applyCalls).toHaveLength(0);
    expect(result.removed).toEqual([]);
  });
});

describe("breakers", () => {
  it("warm-up transient (first probed model) → aborted", async () => {
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "m2"]),
      probeImpl: () => verdictNoneTransient(),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("aborted");
    expect(state.applyCalls).toHaveLength(0);
  });

  it("3 consecutive account vetoes after a healthy first model → aborted", async () => {
    let n = 0;
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "m2", "m3", "m4", "m5"]),
      probeImpl: () => (++n === 1 ? verdictOk() : verdictNoneAccount()),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("aborted");
    expect(state.probeCalls).toHaveLength(4); // warm-up ok + 3-streak
    expect(state.applyCalls).toHaveLength(0);
  });

  it("6 tested / 5 candidates → suspicious, nothing applied", async () => {
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "m2", "m3", "m4", "m5", "m6"]),
      probeImpl: (args) => (args.modelId === "m6" ? verdictOk() : verdictRemove()),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("suspicious");
    expect(state.applyCalls).toHaveLength(0);
  });
});

describe("manual confirmation (two passes, ≥60s gap)", () => {
  it("pass 2 starts ≥60000ms after pass 1 ends; confirmed candidate is applied", async () => {
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "m2"]),
      probeImpl: (args) => (args.modelId === "m1" ? verdictRemove() : verdictOk()),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("applied");
    const pass1End = state.probeCalls.filter((c) => c.at < state.nowMs).length;
    expect(pass1End).toBeGreaterThan(0);
    const calls = state.probeCalls;
    // m1 probed twice (pass1 + pass2); gap between its calls covers inter-model delay + confirm gap
    const m1Calls = calls.filter((c) => c.modelId === "m1");
    expect(m1Calls).toHaveLength(2);
    expect(m1Calls[1].at - m1Calls[0].at).toBeGreaterThanOrEqual(60000);
    expect(result.removed.map((r) => r.id)).toEqual(["m1"]);
    expect(await db.getDisabledByProvider(ALIAS)).toContain("m1"); // builtin remove → disabled
  });

  it("candidate ok in pass 2 → not applied", async () => {
    let m1Calls = 0;
    const { deps } = makeDeps({
      models: manualModels(["m1", "m2"]),
      probeImpl: (args) => {
        if (args.modelId !== "m1") return verdictOk();
        return ++m1Calls === 1 ? verdictRemove() : verdictOk();
      },
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("applied");
    expect(result.removed).toEqual([]);
    expect(await db.getDisabledByProvider(ALIAS)).not.toContain("m1");
  });

  it("events carry verdict/status/per-account detail; listener errors swallowed", async () => {
    const events = [];
    const { deps } = makeDeps({
      models: manualModels(["m1"]),
      probeImpl: () => ({ verdict: "none", reasonCode: "unknown", status: 400, vetoedBy: "inconclusive", accounts: [{ connectionId: "a9", ok: false, reasonCode: "unknown", status: 400 }] }),
    });
    const result = await runModelHealthSweep({
      providerId: PROVIDER, mode: "manual", deps,
      onEvent: (e) => { events.push(e); throw new Error("listener boom"); },
    });
    expect(result.status).toBe("applied"); // inconclusive-only sweep still completes (nothing to apply)
    const tested = events.find((e) => e.type === "tested");
    expect(tested).toMatchObject({ id: "m1", pass: 1, verdict: "none", reasonCode: "unknown", status: 400 });
    expect(tested.accounts).toEqual([{ connectionId: "a9", ok: false, reasonCode: "unknown", status: 400 }]);
    expect(result.inconclusive).toEqual([
      expect.objectContaining({ id: "m1", reasonCode: "unknown", status: 400 }),
    ]);
    expect(events[0]).toMatchObject({ type: "start" });
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });
});

describe("daily suspects", () => {
  const day1Models = () => manualModels(["d1", "d2"]);

  it("day 1 → suspect only; same-day rerun still not applied; day 2 same verdict → applied + suspect cleared", async () => {
    const probeImpl = (args) => (args.modelId === "d1" ? verdictRemove() : verdictOk());
    const d1 = makeDeps({ models: day1Models(), probeImpl });
    const r1 = await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps: d1.deps });
    expect(r1.status).toBe("applied");
    expect(r1.removed).toEqual([]);
    expect(r1.suspects).toEqual([expect.objectContaining({ id: "d1", verdict: "remove" })]);
    expect(await db.getSuspects(ALIAS)).toMatchObject({ "d1\u0000llm": { verdict: "remove", source: "sweep" } });
    expect(await db.getDisabledByProvider(ALIAS)).not.toContain("d1");

    const d1b = makeDeps({ models: day1Models(), probeImpl });
    const r1b = await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps: d1b.deps });
    expect(r1b.removed).toEqual([]);
    expect(await db.getDisabledByProvider(ALIAS)).not.toContain("d1");

    const d2 = makeDeps({ models: day1Models(), probeImpl });
    d2.state.nowMs = new Date(2026, 11, 17, 10, 0, 0).getTime();
    const r2 = await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps: d2.deps });
    expect(r2.removed.map((r) => r.id)).toEqual(["d1"]);
    expect(await db.getSuspects(ALIAS)).toEqual({});
    expect(await db.getDisabledByProvider(ALIAS)).toContain("d1");
  });

  it("day 2 ok → suspect cleared, nothing applied", async () => {
    const d1 = makeDeps({ models: day1Models(), probeImpl: (a) => (a.modelId === "d1" ? verdictRemove() : verdictOk()) });
    await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps: d1.deps });
    expect(Object.keys(await db.getSuspects(ALIAS))).toEqual(["d1\u0000llm"]);

    const d2 = makeDeps({ models: day1Models(), probeImpl: () => verdictOk() });
    d2.state.nowMs = new Date(2026, 11, 17, 10, 0, 0).getTime();
    const r2 = await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps: d2.deps });
    expect(r2.removed).toEqual([]);
    expect(await db.getSuspects(ALIAS)).toEqual({});
  });
});

describe("lease loss, cancellation, untestable kinds", () => {
  it("renew returns false mid-run → lease_lost, nothing applied", async () => {
    let renews = 0;
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "m2", "m3"]),
      probeImpl: () => verdictOk(),
      extraDeps: {
        acquireProviderLease: async () => true,
        renewProviderLease: async () => ++renews >= 2 ? false : true,
        releaseProviderLease: async () => {},
      },
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("lease_lost");
    expect(state.applyCalls).toHaveLength(0);
  });

  it("signal aborted → cancelled", async () => {
    const controller = new AbortController();
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "m2", "m3"]),
      probeImpl: () => { controller.abort(); return verdictOk(); },
    });
    const result = await runModelHealthSweep({
      providerId: PROVIDER, mode: "manual", deps, signal: controller.signal,
    });
    expect(result.status).toBe("cancelled");
    expect(state.applyCalls).toHaveLength(0);
    expect(state.probeCalls).toHaveLength(1);
  });

  it("untestable kinds are never probed", async () => {
    const { state, deps } = makeDeps({
      models: [
        { id: "img-1", type: "image", kind: "image", source: "builtin" },
        { id: "m1", type: "llm", kind: "llm", source: "builtin" },
      ],
      probeImpl: () => verdictOk(),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.untestable).toEqual(["img-1"]);
    expect(state.probeCalls.map((c) => c.modelId)).toEqual(["m1"]);
  });

  it("lease already held by someone else (internal acquire) → busy", async () => {
    const { deps } = makeDeps({
      models: manualModels(["m1"]),
      probeImpl: () => verdictOk(),
      extraDeps: {
        acquireProviderLease: async () => false,
      },
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("busy");
  });
});

describe("audit round: cancellation, pass-2 breakers, minors", () => {
  it("cancel during the final pass-2 probe → cancelled, earlier confirmations NOT applied", async () => {
    const controller = new AbortController();
    let m1Calls = 0;
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "m2"]),
      probeImpl: (args) => {
        if (args.modelId === "m2") return verdictOk();
        m1Calls += 1;
        if (m1Calls === 1) return verdictRemove();
        controller.abort(); // abort lands while the final probe is in flight
        return verdictRemove();
      },
    });
    const result = await runModelHealthSweep({
      providerId: PROVIDER, mode: "manual", deps, signal: controller.signal,
    });
    expect(result.status).toBe("cancelled");
    expect(state.applyCalls).toHaveLength(0);
    expect(await db.getDisabledByProvider(ALIAS)).not.toContain("m1");
  });

  it("three consecutive account vetoes in pass 2 → aborted, nothing applied", async () => {
    let counts = {};
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "c2", "c3", "c4"]),
      probeImpl: (args) => {
        counts[args.modelId] = (counts[args.modelId] || 0) + 1;
        if (args.modelId === "m1") return verdictOk();
        return counts[args.modelId] === 1 ? verdictRemove() : verdictNoneAccount();
      },
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("aborted");
    expect(state.applyCalls).toHaveLength(0);
  });

  it("no candidates → confirmation wait skipped (no ≥60s sleep)", async () => {
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "m2", "m3"]),
      probeImpl: () => verdictOk(),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("applied");
    expect(state.sleeps.every((s) => s <= 3000)).toBe(true);
  });

  it("breaker abort emits an aborted event; applied removals carry per-account detail", async () => {
    const events = [];
    const abortRun = makeDeps({
      models: manualModels(["m1"]),
      probeImpl: () => verdictNoneAccount(),
    });
    await runModelHealthSweep({
      providerId: PROVIDER, mode: "manual", deps: abortRun.deps, onEvent: (e) => events.push(e),
    });
    expect(events.some((e) => e.type === "aborted" && e.reasonCode === "quota")).toBe(true);

    const okRun = makeDeps({
      models: manualModels(["m1"]),
      probeImpl: () => verdictRemove(),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps: okRun.deps });
    expect(result.removed[0]).toMatchObject({ id: "m1", reasonCode: "model_not_found", status: 404 });
    expect(result.removed[0].accounts).toEqual([
      { connectionId: "a1", ok: false, reasonCode: "model_not_found", status: 404 },
    ]);
  });
});

describe("audit round: suspect merge, source separation, generation binding", () => {
  const yesterday = () => new Date(new Date(2026, 11, 16, 10, 0, 0).getTime() - 24 * 3600_000).toISOString();

  it("daily merge: untested suspects preserved, tested-ok suspect cleared", async () => {
    await db.setSuspects(ALIAS, {
      "imp-1": { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: yesterday(), source: "import", generation: 0 },
      "gone-1": { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: yesterday(), source: "sweep", generation: 0 },
      d1: { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: yesterday(), source: "sweep", generation: 0 },
    });
    const { deps } = makeDeps({
      models: manualModels(["d1", "d2"]),
      probeImpl: (a) => (a.modelId === "d2" ? verdictRemove() : verdictOk()),
    });
    await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps });
    const suspects = await db.getSuspects(ALIAS);
    expect(suspects["imp-1"]).toMatchObject({ source: "import" });
    expect(suspects["gone-1"]).toMatchObject({ source: "sweep" });
    expect(suspects.d1).toBeUndefined();
    expect(suspects["d2\u0000llm"]).toMatchObject({ verdict: "remove", source: "sweep" });
  });

  it("daily generation binding: suspect from an older generation does not confirm", async () => {
    await db.setSuspects(ALIAS, {
      d1: { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: yesterday(), source: "sweep", generation: 5 },
      d2: { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: yesterday(), source: "sweep", generation: 0 },
    });
    const { deps } = makeDeps({
      models: manualModels(["d1", "d2"]),
      probeImpl: (a) => (a.modelId === "d1" ? verdictRemove() : verdictOk()),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps });
    expect(result.removed).toEqual([]);
    expect(await db.getDisabledByProvider(ALIAS)).not.toContain("d1");
  });

  it("daily source separation: an import suspect does not confirm via sweep evidence", async () => {
    await db.setSuspects(ALIAS, {
      d1: { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: yesterday(), source: "import", generation: 0 },
    });
    const { deps } = makeDeps({
      models: manualModels(["d1", "d2"]),
      probeImpl: (a) => (a.modelId === "d1" ? verdictRemove() : verdictOk()),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps });
    expect(result.removed).toEqual([]);
    expect(await db.getSuspects(ALIAS).then((s) => s["d1\u0000llm"])).toMatchObject({ source: "sweep" });
  });

  it("manual success clears stale suspects for tested models", async () => {
    await db.setSuspects(ALIAS, {
      m1: { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: yesterday(), source: "sweep", generation: 0 },
      keep: { verdict: "disable", reasonCode: "not_in_plan", firstSeenAt: yesterday(), source: "sweep", generation: 0 },
    });
    const { deps } = makeDeps({
      models: manualModels(["m1", "m2"]),
      probeImpl: () => verdictOk(),
    });
    await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    const suspects = await db.getSuspects(ALIAS);
    expect(suspects.m1).toBeUndefined();
    expect(suspects.keep).toBeDefined();
  });
});

describe("stale-suspect invalidation on abort paths", () => {
  const yesterday = () => new Date(new Date(2026, 11, 16, 10, 0, 0).getTime() - 24 * 3600_000).toISOString();
  const seedSuspect = (id) => db.setSuspects(ALIAS, {
    [id]: { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: yesterday(), source: "sweep", generation: 0 },
  });

  it("daily: day-2 ok then breaker abort clears the day-1 suspect; day-3 candidate cannot confirm", async () => {
    const d1run = makeDeps({
      models: manualModels(["d1", "x1"]),
      probeImpl: (a) => (a.modelId === "d1" ? verdictRemove() : verdictOk()),
    });
    await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps: d1run.deps });
    expect(Object.keys(await db.getSuspects(ALIAS))).toEqual(["d1\u0000llm"]);

    const d2run = makeDeps({
      models: manualModels(["d1", "a1", "a2", "a3"]),
      probeImpl: (a) => (a.modelId === "d1" ? verdictOk() : verdictNoneAccount()),
    });
    d2run.state.nowMs = new Date(2026, 11, 17, 10, 0, 0).getTime();
    const r2 = await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps: d2run.deps });
    expect(r2.status).toBe("aborted");
    // Intervening success must invalidate the suspect even though the run aborted.
    expect(await db.getSuspects(ALIAS)).toEqual({});

    const d3run = makeDeps({
      models: manualModels(["d1", "x1"]),
      probeImpl: (a) => (a.modelId === "d1" ? verdictRemove() : verdictOk()),
    });
    d3run.state.nowMs = new Date(2026, 11, 18, 10, 0, 0).getTime();
    const r3 = await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps: d3run.deps });
    expect(r3.removed).toEqual([]);
    expect(await db.getDisabledByProvider(ALIAS)).not.toContain("d1");
  });

  it("daily: suspicious-ratio abort clears ok-evidenced suspects", async () => {
    await seedSuspect("s1");
    const { state, deps } = makeDeps({
      models: manualModels(["s1", "c1", "c2", "c3", "c4", "c5"]),
      probeImpl: (a) => (a.modelId === "s1" ? verdictOk() : verdictRemove()),
    });
    const r = await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps });
    expect(r.status).toBe("suspicious");
    expect(state.applyCalls).toHaveLength(0);
    expect((await db.getSuspects(ALIAS)).s1).toBeUndefined();
  });

  it("manual: pass-1 breaker abort after an ok clears the stale suspect", async () => {
    await seedSuspect("m1");
    const { deps } = makeDeps({
      models: manualModels(["m1", "a1", "a2", "a3"]),
      probeImpl: (a) => (a.modelId === "m1" ? verdictOk() : verdictNoneAccount()),
    });
    const r = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(r.status).toBe("aborted");
    expect((await db.getSuspects(ALIAS)).m1).toBeUndefined();
  });
});

describe("deny-by-default e2e: audit repros through two passes never reach apply", () => {
  // Probe double that runs the REAL classifier + verdict on the
  // re-audit reproductions. genuine-gone pretends catalog absence on
  // every account (the only shape allowed to remove under the
  // catalog-absence rule); the repros are account failures.
  const reproErrors = {
    "repro-quota": { status: 400, code: "model_not_found", type: "insufficient_quota", message: "Model repro-quota not found" },
    "repro-access": { status: 403, code: "model_not_found", message: "You do not have access to model repro-access" },
    "repro-capacity": { status: 404, message: "Capacity exhausted. The model repro-capacity does not exist." },
    "genuine-gone": { status: 404, code: "model_not_found", message: "The model genuine-gone does not exist" },
  };
  const probeImpl = async (args) => {
    if (args.modelId === "warm-ok") return verdictOk();
    const err = reproErrors[args.modelId];
    const c = classifyProbeFailure({ providerId: args.modelId === "genuine-gone" ? "openai" : PROVIDER, modelId: args.modelId, ...err });
    const { combineAccountResults } = await import("@/lib/modelHealth/verdict.js");
    const per = (connectionId) => ({ connectionId, ok: false, category: c.category, reasonCode: c.reasonCode, status: err.status });
    return combineAccountResults({
      results: [per("a1"), per("a2")],
      vetoes: [],
      catalogAbsent: args.modelId === "genuine-gone",
    });
  };

  it("two passes run; apply receives only the genuine discontinued model", async () => {
    const { state, deps } = makeDeps({
      models: manualModels(["warm-ok", "repro-quota", "repro-access", "genuine-gone"]),
      probeImpl,
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("applied");
    // Two passes really ran: the genuine candidate was probed in pass 1 and pass 2.
    expect(state.probeCalls.filter((c) => c.modelId === "genuine-gone")).toHaveLength(2);
    // Apply was never called with remove/disable for any repro model.
    for (const call of state.applyCalls) {
      for (const action of call.actions || []) {
        expect(["repro-quota", "repro-access"]).not.toContain(action.id);
      }
    }
    expect(state.applyCalls.flatMap((c) => (c.actions || []).map((a) => a.id))).toEqual(["genuine-gone"]);
    expect(result.removed.map((r) => r.id)).toEqual(["genuine-gone"]);
    const disabled = await db.getDisabledByProvider(ALIAS);
    expect(disabled).toContain("genuine-gone");
    expect(disabled).not.toContain("repro-quota");
    expect(disabled).not.toContain("repro-access");
  });
});

describe("listModelsToTest", () => {
  it("live-only model gets source live; disabled excluded; custom wins over live", async () => {
    h.liveModels = [{ id: "live-only-1" }, { id: "custom-wins-1" }];
    await db.addCustomModel({ providerAlias: "zd", id: "custom-wins-1", type: "llm" });
    await db.disableModels("zd", ["live-only-1"]);
    const { storageAlias, models } = await listModelsToTest("zed");
    expect(storageAlias).toBe("zd"); // zed's storage alias
    expect(models.find((m) => m.id === "live-only-1")).toBeUndefined();
    expect(models.find((m) => m.id === "custom-wins-1")).toMatchObject({ source: "custom", shadowedSources: ["live"] });
    await db.enableModels("zd", ["live-only-1"]);
    const again = await listModelsToTest("zed");
    expect(again.models.find((m) => m.id === "live-only-1")).toMatchObject({ source: "live", kind: "llm" });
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

describe("review verdicts, (id,type) conflicts, stale evidence on throw, abort-in-apply", () => {
  const verdictReview = (reasonCode = "possibly_discontinued") => ({ verdict: "review", reasonCode, status: 404, accounts: [{ connectionId: "a1", ok: false, reasonCode, status: 404 }] });
  const verdictDisable = () => ({ verdict: "disable", reasonCode: "not_in_plan", status: 403, accounts: [{ connectionId: "a1", ok: false, reasonCode: "not_in_plan", status: 403 }] });

  it("review verdict → recorded + persisted, apply receives no actions", async () => {
    const { state, deps } = makeDeps({
      models: manualModels(["m1", "m2"]),
      probeImpl: (args) => (args.modelId === "m1" ? verdictReview() : verdictOk()),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("applied");
    expect(result.review).toMatchObject([{ id: "m1", type: "llm", reasonCode: "possibly_discontinued", status: 404 }]);
    expect(state.applyCalls).toHaveLength(1);
    expect(state.applyCalls[0].actions).toEqual([]);
    expect(await db.getReviewEntries(ALIAS)).toMatchObject([{ id: "m1", type: "llm", reasonCode: "possibly_discontinued" }]);
  });

  it("same id, conflicting verdicts across types → no action on either", async () => {
    const models = [
      { id: "dual", type: "llm", kind: "llm", source: "builtin" },
      { id: "dual", type: "embedding", kind: "embedding", source: "builtin" },
    ];
    const { state, deps } = makeDeps({
      models,
      probeImpl: (args) => (args.kind === "llm" ? verdictRemove() : verdictDisable()),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("applied");
    // The llm remove reaches apply flagged not-id-wide (sibling never
    // confirmed) and apply drops/reports it — nothing is written.
    expect(state.applyCalls[0].actions).toMatchObject([{ id: "dual", type: "llm", idWideConfirmed: false }]);
    expect(result.revalidationDropped).toContain("dual");
    expect(result.removed).toEqual([]);
    expect(result.disabled).toEqual([]);
    // llm remove declines (sibling not confirmed); embedding disable
    // evidence is recorded as a review suggestion, never applied.
    expect(result.inconclusive.map((e) => e.id)).toEqual(["dual"]);
    expect(result.review).toMatchObject([{ id: "dual", type: "embedding", reasonCode: "possibly_not_in_plan" }]);
    expect(await db.getDisabledByProvider(ALIAS)).toEqual([]);
  });

  it("same id, same verdict across types → both confirmed and applied", async () => {
    const models = [
      { id: "dual", type: "llm", kind: "llm", source: "builtin" },
      { id: "dual", type: "embedding", kind: "embedding", source: "builtin" },
    ];
    const { deps } = makeDeps({ models, probeImpl: () => verdictRemove() });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.removed.map((r) => r.id)).toEqual(["dual", "dual"]);
  });

  it("thrown probe invalidates the stale suspect recorded earlier in the run", async () => {
    await db.setSuspects(ALIAS, {
      [`m1\u0000llm`]: { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: new Date(2026, 11, 15, 10).toISOString(), source: "sweep", generation: 0 },
    });
    let n = 0;
    const { deps } = makeDeps({
      models: manualModels(["m1", "m2"]),
      probeImpl: () => {
        n += 1;
        if (n === 2) throw new Error("boom");
        return verdictOk();
      },
    });
    await expect(runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps })).rejects.toThrow("boom");
    expect(await db.getSuspects(ALIAS)).toEqual({});
  });

  it("abort inside the applying callback (real apply) → cancelled, nothing applied", async () => {
    const controller = new AbortController();
    const { deps } = makeDeps({
      models: manualModels(["m1"]),
      probeImpl: () => verdictRemove(),
      applyImpl: async (args) => {
        controller.abort();
        return realApplySweepActions(args);
      },
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", signal: controller.signal, deps });
    expect(result.status).toBe("cancelled");
    expect(result.removed).toEqual([]);
    expect(await db.getDisabledByProvider(ALIAS)).toEqual([]);
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
  });

  it("daily review verdicts are recorded but never applied, even on day two", async () => {
    const { state, deps } = makeDeps({
      models: manualModels(["m1"]),
      probeImpl: () => verdictReview("possibly_not_in_plan"),
    });
    const day1 = await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps });
    expect(day1.status).toBe("applied");
    expect(day1.review).toHaveLength(1);
    state.nowMs += 24 * 60 * 60 * 1000;
    const day2 = await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps });
    expect(day2.status).toBe("applied");
    expect(day2.removed).toEqual([]);
    expect(day2.disabled).toEqual([]);
    expect(await db.getReviewEntries(ALIAS)).toMatchObject([{ id: "m1", reasonCode: "possibly_not_in_plan" }]);
    expect(await db.getSuspects(ALIAS)).toEqual({});
  });
});

describe("catalog-absence rule: origin, sanity, both passes, plan verdicts", () => {
  const verdictDisable = () => ({ verdict: "disable", reasonCode: "not_in_plan", status: 403, accounts: [{ connectionId: "a1", ok: false, reasonCode: "not_in_plan", status: 403 }] });

  it("custom-origin remove candidate → review, never auto-removed", async () => {
    const { state, deps } = makeDeps({
      models: [
        { id: "warm-ok", type: "llm", kind: "llm", source: "builtin" },
        { id: "gone-custom", type: "llm", kind: "llm", source: "custom" },
      ],
      probeImpl: (args) => (args.modelId === "warm-ok" ? verdictOk() : verdictRemove()),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("applied");
    expect(result.removed).toEqual([]);
    expect(state.applyCalls.flatMap((c) => (c.actions || []).map((a) => a.id))).not.toContain("gone-custom");
    expect(result.review).toMatchObject([{ id: "gone-custom", reasonCode: "possibly_discontinued" }]);
    expect(await db.getDisabledByProvider(ALIAS)).not.toContain("gone-custom");
  });

  it("absence sanity: ≥5 absent candidates in one run → suspicious catalog, all to review", async () => {
    const gone = ["gone-1", "gone-2", "gone-3", "gone-4", "gone-5"];
    const fillers = ["ok-1", "ok-2", "ok-3", "ok-4", "ok-5", "ok-6"];
    const { state, deps } = makeDeps({
      models: manualModels(["warm-ok", ...gone, ...fillers]),
      probeImpl: (args) => (gone.includes(args.modelId) ? verdictRemove() : verdictOk()),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.status).toBe("applied");
    expect(result.removed).toEqual([]);
    expect(result.review.map((r) => r.id).sort()).toEqual([...gone].sort());
    expect(state.applyCalls.flatMap((c) => (c.actions || []).map((a) => a.id))).toEqual([]);
    expect(await db.getDisabledByProvider(ALIAS)).toEqual([]);
  });

  it("catalog absence must hold on BOTH passes (pass-2 refetch sees the model back → review)", async () => {
    let fetchCalls = 0;
    const { state, deps } = makeDeps({
      models: manualModels(["warm-ok", "alpha"]),
      probeImpl: async (args) => {
        if (args.modelId === "warm-ok") return verdictOk();
        const { catalogAbsence } = await import("@/lib/modelHealth/catalog.js");
        const absent = catalogAbsence(args.catalogs || [], ["a1"], ["alpha"]);
        return absent ? verdictRemove() : { verdict: "review", reasonCode: "possibly_discontinued", status: 404, accounts: [{ connectionId: "a1", ok: false, reasonCode: "possibly_discontinued", status: 404 }] };
      },
      extraDeps: {
        fetchProviderCatalogs: async () => {
          fetchCalls += 1;
          const ids = fetchCalls === 1 ? new Set(["warm-ok"]) : new Set(["warm-ok", "alpha"]);
          return [{ connectionId: "a1", ok: true, ids }];
        },
      },
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(fetchCalls).toBeGreaterThanOrEqual(2);
    expect(result.removed).toEqual([]);
    expect(state.applyCalls.flatMap((c) => (c.actions || []).map((a) => a.id))).not.toContain("alpha");
    expect(result.review).toMatchObject([{ id: "alpha", reasonCode: "possibly_discontinued" }]);
  });

  it("legacy bare-id suspect never confirms (discarded, fresh (id,type) chain starts)", async () => {
    const yesterday = () => new Date(new Date(2026, 11, 16, 10, 0, 0).getTime() - 24 * 3600_000).toISOString();
    await db.setSuspects(ALIAS, {
      solo: { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: yesterday(), source: "sweep", generation: 0 },
    });
    const { state, deps } = makeDeps({
      models: manualModels(["solo"]),
      probeImpl: () => verdictRemove(),
    });
    const day1 = await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps });
    expect(day1.removed).toEqual([]);
    const after1 = await db.getSuspects(ALIAS);
    expect(after1.solo).toBeUndefined();
    expect(after1["solo\u0000llm"]).toMatchObject({ verdict: "remove", source: "sweep" });
    state.nowMs += 24 * 60 * 60 * 1000;
    const day2 = await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps });
    expect(day2.removed.map((r) => r.id)).toEqual(["solo"]);
  });

  it("observation recorded before lease renewal: renew throw still invalidates the stale suspect", async () => {
    const yesterday = () => new Date(new Date(2026, 11, 16, 10, 0, 0).getTime() - 24 * 3600_000).toISOString();
    await db.setSuspects(ALIAS, {
      "m1\u0000llm": { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: yesterday(), source: "sweep", generation: 0 },
    });
    const { deps } = makeDeps({
      models: manualModels(["m1"]),
      probeImpl: () => verdictOk(),
      extraDeps: { renewProviderLease: async () => { throw new Error("lease backend down"); } },
    });
    await expect(runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps })).rejects.toThrow();
    expect(await db.getSuspects(ALIAS)).toEqual({});
  });

  it("daily merge preserves pending review entries on ok/inconclusive (manual retest may drop)", async () => {
    const seed = [
      { id: "m1", type: "llm", reasonCode: "possibly_discontinued", status: 404, at: "2026-12-16T09:00:00.000Z" },
      { id: "m2", type: "llm", reasonCode: "possibly_not_in_plan", status: 403, at: "2026-12-16T09:00:00.000Z" },
    ];
    await db.setReviewEntries(ALIAS, seed);
    const { deps } = makeDeps({
      models: manualModels(["m1", "m2"]),
      probeImpl: (a) => (a.modelId === "m1" ? verdictOk() : verdictNoneTransient()),
    });
    await runModelHealthSweep({ providerId: PROVIDER, mode: "daily", deps });
    expect(await db.getReviewEntries(ALIAS)).toMatchObject(seed);
    // A user-run manual sweep is fresh evidence: ok/inconclusive today
    // supersedes the stale pending entries for probed models.
    await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(await db.getReviewEntries(ALIAS)).toEqual([]);
  });

  it("a probe 'disable' verdict is recorded as review, never applied", async () => {
    const { state, deps } = makeDeps({
      models: manualModels(["warm-ok", "alpha"]),
      probeImpl: (args) => (args.modelId === "warm-ok" ? verdictOk() : verdictDisable()),
    });
    const result = await runModelHealthSweep({ providerId: PROVIDER, mode: "manual", deps });
    expect(result.disabled).toEqual([]);
    expect(state.applyCalls.flatMap((c) => (c.actions || []).map((a) => a.id))).not.toContain("alpha");
    expect(result.review).toMatchObject([{ id: "alpha", reasonCode: "possibly_not_in_plan" }]);
  });
});
