// Task 4 — daily auto-import runner + scheduler. Covers
// src/lib/modelImport/{autoImport,scheduler}.js.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";

// Own throwaway DATA_DIR for this file. The suspect/tombstone tests below
// write through the real SQLite layer; sharing the run-wide temp DB with the
// other files executing in parallel made them fail with "database is
// locked" under full-suite load. Hoisted so it is set before the static
// import of autoImport.js pulls in the DB layer.
const isolatedDataDir = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const previous = process.env.DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-mi-sched-"));
  process.env.DATA_DIR = dir;
  return { dir, previous };
});

afterAll(async () => {
  const fs = await import("node:fs");
  fs.rmSync(isolatedDataDir.dir, { recursive: true, force: true });
  if (isolatedDataDir.previous === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = isolatedDataDir.previous;
});
import {
  isAutoImportDue,
  runAutoImportForProvider,
  runAllAutoImports,
} from "../../src/lib/modelImport/autoImport.js";

// ---------------------------------------------------------------------------
// isAutoImportDue — pure predicate
// ---------------------------------------------------------------------------
describe("isAutoImportDue", () => {
  it("is false when the rule is disabled", () => {
    const cfg = { enabled: false, hour: 4, lastRunAt: null };
    expect(isAutoImportDue(cfg, new Date(2026, 0, 1, 10, 0))).toBe(false);
  });

  it("is false before the configured hour, even with no prior run", () => {
    const cfg = { enabled: true, hour: 4, lastRunAt: null };
    expect(isAutoImportDue(cfg, new Date(2026, 0, 1, 3, 59))).toBe(false);
  });

  it("is false when already run today (same local calendar day, later hour)", () => {
    const cfg = { enabled: true, hour: 4, lastRunAt: new Date(2026, 0, 1, 5, 0).toISOString() };
    expect(isAutoImportDue(cfg, new Date(2026, 0, 1, 20, 0))).toBe(false);
  });

  it("is true once the local day has rolled over since the last run", () => {
    const cfg = { enabled: true, hour: 4, lastRunAt: new Date(2026, 0, 1, 5, 0).toISOString() };
    expect(isAutoImportDue(cfg, new Date(2026, 0, 2, 4, 0))).toBe(true);
  });

  it("is true at/after the configured hour when lastRunAt is null", () => {
    const cfg = { enabled: true, hour: 4, lastRunAt: null };
    expect(isAutoImportDue(cfg, new Date(2026, 0, 1, 4, 0))).toBe(true);
    expect(isAutoImportDue(cfg, new Date(2026, 0, 1, 23, 0))).toBe(true);
  });

  it("clamps a non-integer or out-of-range hour to the default (4)", () => {
    for (const badHour of [-1, 24, 3.5, NaN, "4", null, undefined]) {
      const cfg = { enabled: true, hour: badHour, lastRunAt: null };
      expect(isAutoImportDue(cfg, new Date(2026, 0, 1, 3, 59))).toBe(false);
      expect(isAutoImportDue(cfg, new Date(2026, 0, 1, 4, 0))).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// runAutoImportForProvider
// ---------------------------------------------------------------------------
// runAutoImportForProvider — import flow under the import-auto lease (Task 13)
// ---------------------------------------------------------------------------
describe("runAutoImportForProvider (import flow)", () => {
  const rule = { filters: {}, testFirst: true };
  const baseDeps = (over = {}) => ({
    hasUsableAccount: async () => true,
    // Lease functions stay REAL by default: the suspect transaction checks
    // isLeaseHeldTx against the persisted row, so a mocked acquire would
    // (correctly) read as lease_lost. Tests override only where noted.
    listImportCandidates: async () => ({
      storageAlias: "oc",
      candidates: [
        { id: "good-1", kind: "llm", name: "Good" },
        { id: "bad-1", kind: "llm", name: "Bad" },
      ],
    }),
    runImport: async () => ({
      imported: ["good-1"],
      failed: [{ id: "bad-1", verdict: "remove", reasonCode: "model_not_found", status: 404, accounts: [] }],
    }),
    ...over,
  });

  it("skips with no_accounts when the provider has no usable account", async () => {
    const listImportCandidates = vi.fn();
    const result = await runAutoImportForProvider("opencode", rule, baseDeps({
      hasUsableAccount: async () => false,
      listImportCandidates,
    }));
    expect(result).toEqual({ providerId: "opencode", skipped: "no_accounts" });
    expect(listImportCandidates).not.toHaveBeenCalled();
  });

  it("acquires import-auto lease, runs import with concurrency 1, releases", async () => {
    const db = await import("@/lib/db/index.js");
    const acquireProviderLease = vi.fn((...a) => db.acquireProviderLease(...a));
    const releaseProviderLease = vi.fn((...a) => db.releaseProviderLease(...a));
    const runImport = vi.fn(async () => ({ imported: ["good-1"], failed: [] }));
    const result = await runAutoImportForProvider("opencode", rule, baseDeps({
      acquireProviderLease, releaseProviderLease, runImport,
    }));
    expect(acquireProviderLease.mock.calls[0][1]).toMatch(/^import-auto:/);
    expect(runImport).toHaveBeenCalledWith(expect.objectContaining({
      providerId: "opencode", storageAlias: "oc", concurrency: 1, testFirst: true,
    }));
    const owner = acquireProviderLease.mock.calls[0][1];
    expect(releaseProviderLease).toHaveBeenCalledWith("opencode", owner);
    expect(result).toMatchObject({ providerId: "opencode", imported: ["good-1"], failed: [] });
  });

  it("lease busy → skipped busy, import not run", async () => {
    const runImport = vi.fn();
    const result = await runAutoImportForProvider("opencode", rule, baseDeps({
      acquireProviderLease: async () => false,
      runImport,
    }));
    expect(result).toEqual({ providerId: "opencode", skipped: "busy" });
    expect(runImport).not.toHaveBeenCalled();
  });

  it("candidates failure → errorCode candidates_failed (no raw text)", async () => {
    const result = await runAutoImportForProvider("opencode", rule, baseDeps({
      listImportCandidates: async () => { throw new Error("upstream SECRET_RAW"); },
    }));
    expect(result).toEqual({ providerId: "opencode", errorCode: "candidates_failed" });
    expect(JSON.stringify(result)).not.toContain("SECRET_RAW");
  });

  it("runImport failure → errorCode import_failed (no raw text)", async () => {
    const result = await runAutoImportForProvider("opencode", rule, baseDeps({
      runImport: async () => { throw new Error("write SECRET_RAW"); },
    }));
    expect(result).toEqual({ providerId: "opencode", errorCode: "import_failed" });
    expect(JSON.stringify(result)).not.toContain("SECRET_RAW");
  });

  it("stores remove/disable probe verdicts as suspects (source import) in one lease-checked transaction", async () => {
    const db = await import("@/lib/db/index.js");
    const alias = `auto-suspect-${Date.now()}`;
    const result = await runAutoImportForProvider("opencode", rule, baseDeps({
      listImportCandidates: async () => ({
        storageAlias: alias,
        candidates: [
          { id: "good-1", kind: "llm", name: "Good" },
          { id: "bad-1", kind: "llm", name: "Bad" },
          { id: "plan-1", kind: "llm", name: "Plan" },
        ],
      }),
      runImport: async () => ({
        imported: ["good-1"],
        failed: [
          { id: "bad-1", verdict: "remove", reasonCode: "model_not_found", status: 404, accounts: [] },
          { id: "plan-1", verdict: "disable", reasonCode: "not_in_plan", status: 403, accounts: [] },
        ],
      }),
    }));
    expect(result.errorCode).toBeUndefined();
    const suspects = await db.getSuspects(alias);
    expect(suspects["bad-1\u0000llm"]).toMatchObject({ verdict: "remove", reasonCode: "model_not_found", source: "import" });
    expect(suspects["plan-1\u0000llm"]).toMatchObject({ verdict: "disable", reasonCode: "not_in_plan", source: "import" });
    await db.setSuspects(alias, {});
  });

  it("later-local-day identical verdict → tombstone added and suspect cleared", async () => {
    const db = await import("@/lib/db/index.js");
    const alias = `auto-confirm-${Date.now()}`;
    const yesterday = new Date(Date.now() - 24 * 3600_000).toISOString();
    await db.setSuspects(alias, {
      "bad-1\u0000llm": { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: yesterday, source: "import", generation: 0 },
    });
    await runAutoImportForProvider("opencode", rule, baseDeps({
      listImportCandidates: async () => ({
        storageAlias: alias,
        candidates: [{ id: "bad-1", kind: "llm", name: "Bad" }, { id: "good-1", kind: "llm", name: "Good" }],
      }),
      runImport: async () => ({
        imported: ["good-1"],
        failed: [{ id: "bad-1", verdict: "remove", reasonCode: "model_not_found", status: 404, accounts: [] }],
      }),
    }));
    expect(await db.getSuspects(alias)).toEqual({});
    expect(await db.getRemovedModels(alias)).toMatchObject([{ id: "bad-1", reason: "discontinued" }]);
    await db.clearRemovedModels(alias, null);
  });

  it("suspicious ratio guard: >80% verdict failures with ≥5 tested writes no suspects", async () => {
    const db = await import("@/lib/db/index.js");
    const alias = `auto-suspicious-${Date.now()}`;
    const ids = ["b1", "b2", "b3", "b4", "b5", "g1"];
    await runAutoImportForProvider("opencode", rule, baseDeps({
      listImportCandidates: async () => ({
        storageAlias: alias,
        candidates: ids.map((id) => ({ id, kind: "llm", name: id })),
      }),
      runImport: async () => ({
        imported: ["g1"],
        failed: ids.slice(0, 5).map((id) => ({ id, verdict: "remove", reasonCode: "model_not_found", status: 404, accounts: [] })),
      }),
    }));
    expect(await db.getSuspects(alias)).toEqual({});
    expect(await db.getRemovedModels(alias)).toEqual([]);
  });

  it("suspicious run still clears stale suspects for imported models (no new writes)", async () => {
    const db = await import("@/lib/db/index.js");
    const alias = `auto-susp-stale-${Date.now()}`;
    const yesterday = new Date(Date.now() - 24 * 3600_000).toISOString();
    await db.setSuspects(alias, {
      "g1": { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: yesterday, source: "import", generation: 0 },
    });
    const ids = ["b1", "b2", "b3", "b4", "b5", "g1"];
    await runAutoImportForProvider("opencode", rule, baseDeps({
      listImportCandidates: async () => ({
        storageAlias: alias,
        candidates: ids.map((id) => ({ id, kind: "llm", name: id })),
      }),
      runImport: async () => ({
        imported: ["g1"],
        failed: ids.slice(0, 5).map((id) => ({ id, verdict: "remove", reasonCode: "model_not_found", status: 404, accounts: [] })),
      }),
    }));
    // Suspicious blocks NEW suspects/tombstones, but the imported model's
    // stale suspect (intervening success) must still be cleared.
    expect(await db.getSuspects(alias)).toEqual({});
    expect(await db.getRemovedModels(alias)).toEqual([]);
    await db.setSuspects(alias, {});
  });

  it("generation moved during probes → no confirmation, stale suspect cleared", async () => {
    const db = await import("@/lib/db/index.js");
    const alias = `auto-genmove-${Date.now()}`;
    const yesterday = new Date(Date.now() - 24 * 3600_000).toISOString();
    await db.setSuspects(alias, {
      "bad-1": { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: yesterday, source: "import", generation: 0 },
    });
    await runAutoImportForProvider("opencode", rule, baseDeps({
      listImportCandidates: async () => ({
        storageAlias: alias,
        candidates: [{ id: "bad-1", kind: "llm", name: "Bad" }],
      }),
      runImport: async () => {
        // Intervening manual edit during the probe window bumps the generation.
        await db.addCustomModel({ providerAlias: alias, id: "bad-1", type: "llm" });
        await db.deleteCustomModel({ providerAlias: alias, id: "bad-1", type: "llm" });
        return {
          imported: [],
          failed: [{ id: "bad-1", verdict: "remove", reasonCode: "model_not_found", status: 404, accounts: [] }],
        };
      },
    }));
    expect(await db.getSuspects(alias)).toEqual({});
    expect(await db.getRemovedModels(alias)).toEqual([]);
    await db.setSuspects(alias, {});
  });
});

describe("runImport transactional lease guard", () => {
  it("lease stolen between renew and write → model NOT written; clean run writes", async () => {
    const db = await import("@/lib/db/index.js");
    const { runImport } = await import("@/lib/modelImport/runImport.js");
    // Unique providerId: lease rows are keyed by provider, so a leaked
    // lease here must never block other tests using real providers.
    const providerId = `txlease-prov-${Date.now()}`;
    const alias = `txlease-${Date.now()}`;
    const TTL = 60_000;
    const owner1 = `import-auto:txok-${Date.now()}`;
    const owner2 = `import-auto:txsteal-${Date.now()}`;
    try {
      // Positive control: renew succeeds, nobody steals → write lands.
      await db.acquireProviderLease(providerId, owner1, TTL);
      const okRun = await runImport({
        providerId, storageAlias: alias, models: [{ id: "txm-1", kind: "llm" }], testFirst: false, leaseOwner: owner1,
        deps: { beforeWrite: () => db.renewProviderLease(providerId, owner1, TTL) },
      });
      expect(okRun.imported).toEqual(["txm-1"]);
      expect((await db.getCustomModels()).filter((m) => m.providerAlias === alias)).toHaveLength(1);
      await db.releaseProviderLease(providerId, owner1);
      await db.deleteCustomModel({ providerAlias: alias, id: "txm-1", type: "llm" });

      // Lease stolen AFTER the renew check but BEFORE the write transaction:
      // the in-transaction ownership check must stop the write.
      await db.acquireProviderLease(providerId, owner2, TTL);
      const stolenRun = await runImport({
        providerId, storageAlias: alias, models: [{ id: "txm-2", kind: "llm" }], testFirst: false, leaseOwner: owner2,
        deps: {
          beforeWrite: async () => {
            const ok = await db.renewProviderLease(providerId, owner2, TTL);
            await db.releaseProviderLease(providerId, owner2);
            await db.acquireProviderLease(providerId, "thief", TTL);
            return ok;
          },
        },
      });
      expect(stolenRun.imported).toEqual([]);
      expect(stolenRun.failed).toEqual([expect.objectContaining({ id: "txm-2", reasonCode: "lease_lost" })]);
      expect((await db.getCustomModels()).filter((m) => m.providerAlias === alias)).toEqual([]);
    } finally {
      await db.releaseProviderLease(providerId, owner1).catch(() => {});
      await db.releaseProviderLease(providerId, owner2).catch(() => {});
      await db.releaseProviderLease(providerId, "thief").catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// runAllAutoImports
// ---------------------------------------------------------------------------
describe("runAutoImportForProvider — restored main behaviours", () => {
  const baseDeps = (over = {}) => ({
    hasUsableAccount: async () => true,
    listImportCandidates: async () => ({
      storageAlias: "oc",
      candidates: [
        { id: "new-1", kind: "llm", name: "New", alreadyImported: false, removed: false },
        { id: "old-1", kind: "llm", name: "Old", alreadyImported: true, removed: false },
        { id: "gone-1", kind: "llm", name: "Gone", alreadyImported: false, removed: true },
        { id: "dis-1", kind: "llm", name: "Dis", alreadyImported: false, removed: false },
      ],
    }),
    runImport: async () => ({ imported: [], failed: [] }),
    ...over,
  });

  it("forces onlyNew and excludes removed + disabled ids even when the saved rule says onlyNew:false", async () => {
    const db = await import("@/lib/db/index.js");
    await db.disableModels("oc", ["dis-1"]);
    const runImport = vi.fn(async () => ({ imported: ["new-1"], failed: [] }));
    await runAutoImportForProvider("opencode", { filters: { onlyNew: false }, testFirst: false }, baseDeps({ runImport }));
    expect(runImport).toHaveBeenCalledTimes(1);
    expect(runImport.mock.calls[0][0].models.map((m) => m.id)).toEqual(["new-1"]);
  });

  it("passes forceKind llm for compatible providers and none for registry providers", async () => {
    const runImport = vi.fn(async () => ({ imported: [], failed: [] }));
    await runAutoImportForProvider("openai-compatible-node", { filters: {}, testFirst: false }, baseDeps({
      runImport,
      listImportCandidates: async () => ({
        storageAlias: "openai-compatible-node",
        candidates: [{ id: "e1", kind: "embedding", name: "E", alreadyImported: false, removed: false }],
      }),
    }));
    expect(runImport.mock.calls[0][0].forceKind).toBe("llm");

    const runImport2 = vi.fn(async () => ({ imported: [], failed: [] }));
    await runAutoImportForProvider("opencode", { filters: {}, testFirst: false }, baseDeps({ runImport: runImport2 }));
    expect(runImport2.mock.calls[0][0].forceKind).toBeUndefined();
  });

  it("runAllAutoImports runs a real saveImportRule rule (no enabled field) and skips only explicit enabled:false", async () => {
    const { saveImportRule } = await import("../../src/lib/modelImport/rules.js");
    const db = await import("@/lib/db/index.js");
    const stamp = Date.now();
    const goodId = `realrule-${stamp}`;
    const offId = `offrule-${stamp}`;
    const saved = await saveImportRule(goodId, { filters: {}, testFirst: false });
    expect(saved.enabled).toBeUndefined();
    const settings = await db.getSettings();
    await db.updateSettings({
      autoModelImportRules: {
        ...(settings.autoModelImportRules || {}),
        [offId]: { filters: {}, testFirst: false, enabled: false },
      },
    });
    const seen = [];
    const result = await runAllAutoImports({
      runAutoImportForProvider: async (providerId) => { seen.push(providerId); return { providerId, imported: [], failed: [] }; },
    });
    expect(seen).toContain(goodId);
    expect(seen).not.toContain(offId);
    expect(result.busy).toBe(false);
    await db.deleteImportRule?.(goodId).catch(() => {});
  });

  it("untestable kinds do not dilute the suspicious ratio", async () => {
    const db = await import("@/lib/db/index.js");
    const alias = `auto-ratio-${Date.now()}`;
    const ids = ["b1", "b2", "b3", "b4", "b5", "i1", "i2", "i3", "i4", "i5"];
    await runAutoImportForProvider("opencode", { filters: {}, testFirst: true }, {
      hasUsableAccount: async () => true,
      listImportCandidates: async () => ({
        storageAlias: alias,
        candidates: ids.map((id) => ({ id, kind: id.startsWith("i") ? "image" : "llm", name: id, alreadyImported: false, removed: false })),
      }),
      runImport: async () => ({
        imported: [],
        failed: [
          ...ids.slice(0, 5).map((id) => ({ id, verdict: "remove", reasonCode: "model_not_found", status: 404, accounts: [] })),
          ...ids.slice(5).map((id) => ({ id, verdict: "none", reasonCode: "untestable_kind", status: null, accounts: [] })),
        ],
      }),
    });
    // 5 of 5 actually-probed models failed (50% of the 10 filtered rows):
    // the ratio guard must suppress suspects.
    expect(await db.getSuspects(alias)).toEqual({});
    expect(await db.getRemovedModels(alias)).toEqual([]);
  });
});

describe("runImport probe kind vs stored kind", () => {
  it("probes with the model's own kind but stores forceKind", async () => {
    const { runImport } = await import("../../src/lib/modelImport/runImport.js");
    const probedKinds = [];
    const stored = [];
    await runImport({
      providerId: "openai-compatible-node",
      storageAlias: "openai-compatible-node",
      models: [{ id: "emb-1", kind: "embedding", name: "Emb" }],
      testFirst: true,
      forceKind: "llm",
      concurrency: 1,
      deps: {
        probe: async ({ kind }) => { probedKinds.push(kind); return { verdict: "ok", reasonCode: null, status: 200, accounts: [] }; },
        addModel: async (m) => { stored.push(m); },
        saveMeta: async () => {},
      },
    });
    expect(probedKinds).toEqual(["embedding"]);
    expect(stored[0].type).toBe("llm");
  });
});

describe("runAllAutoImports (import flow)", () => {
  it("runs enabled rules only and persists lastRunAt/lastResult", async () => {
    const saved = [];
    const runAutoImportForProviderFn = vi.fn(async (providerId) => ({
      providerId, imported: ["m1"], failed: [],
    }));
    const result = await runAllAutoImports({
      getSettings: async () => ({ autoModelImport: { enabled: true, lastRunAt: null } }),
      updateSettings: async (updates) => { saved.push(updates); },
      listImportRules: async () => ({ good: { enabled: true }, off: { enabled: false } }),
      runAutoImportForProvider: runAutoImportForProviderFn,
    });
    expect(result.busy).toBe(false);
    expect(runAutoImportForProviderFn).toHaveBeenCalledTimes(1);
    expect(result.providers).toEqual([{ providerId: "good", imported: ["m1"], failed: [] }]);
    expect(saved).toHaveLength(1);
    expect(saved[0].autoModelImport.lastRunAt).toBe(result.at);
    expect(saved[0].autoModelImport.lastResult).toEqual({ at: result.at, providers: result.providers });
  });

  it("all providers errored → lastRunAt unchanged, lastResult still persisted with errorCode", async () => {
    const saved = [];
    const result = await runAllAutoImports({
      getSettings: async () => ({ autoModelImport: { enabled: true, lastRunAt: "2020-01-01T00:00:00.000Z" } }),
      updateSettings: async (updates) => { saved.push(updates); },
      listImportRules: async () => ({ bad: { enabled: true } }),
      runAutoImportForProvider: async () => ({ providerId: "bad", errorCode: "import_failed" }),
    });
    expect(result.providers).toEqual([{ providerId: "bad", errorCode: "import_failed" }]);
    expect(saved[0].autoModelImport.lastRunAt).toBe("2020-01-01T00:00:00.000Z");
    expect(saved[0].autoModelImport.lastResult.providers).toEqual(result.providers);
  });

  it("single-flight: a call made while a sweep is in progress returns {busy: true}", async () => {
    let releaseFirst;
    const gate = new Promise((resolve) => { releaseFirst = resolve; });
    const deps = {
      getSettings: async () => ({ autoModelImport: { enabled: true, lastRunAt: null } }),
      updateSettings: async () => {},
      listImportRules: async () => { await gate; return {}; },
      runAutoImportForProvider: async () => ({ providerId: "x", imported: [], failed: [] }),
    };
    const first = runAllAutoImports(deps);
    const second = runAllAutoImports(deps);
    await expect(second).resolves.toEqual({ busy: true });
    releaseFirst();
    expect((await first).busy).toBe(false);
    const third = await runAllAutoImports({ ...deps, listImportRules: async () => ({}) });
    expect(third.busy).toBe(false);
  });

  it("collaborator throw → { busy: false, errorCode: 'import_failed' } with no raw text, lock released", async () => {
    const first = await runAllAutoImports({
      getSettings: async () => { throw new Error("db unreachable SECRET"); },
      updateSettings: async () => {},
      listImportRules: async () => ({}),
      runAutoImportForProvider: async () => ({ providerId: "x", imported: [], failed: [] }),
    });
    expect(first).toEqual({ busy: false, errorCode: "import_failed" });
    expect(JSON.stringify(first)).not.toContain("SECRET");
    const second = await runAllAutoImports({
      getSettings: async () => ({ autoModelImport: { enabled: true, lastRunAt: null } }),
      updateSettings: async () => {},
      listImportRules: async () => ({}),
      runAutoImportForProvider: async () => ({ providerId: "x", imported: [], failed: [] }),
    });
    expect(second.busy).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe("startAutoModelImport / stopAutoModelImport", () => {
  const dbModulePath = "../../src/lib/db/index.js";
  const autoImportModulePath = "../../src/lib/modelImport/autoImport.js";

  const dailyModulePath = "../../src/lib/modelHealth/daily.js";

  let getSettingsMock;
  let isAutoImportDueMock;
  let runAllAutoImportsMock;
  let runAllHealthSweepsMock;

  beforeEach(() => {
    // The health sweep uses the real daily clock check. Exercise it after
    // the configured 04:00 start even when CI runs before dawn.
    vi.useFakeTimers({ now: new Date(2026, 0, 1, 5, 0) });
    getSettingsMock = vi.fn(async () => ({
      autoModelImport: { enabled: true, hour: 4, lastRunAt: null, lastResult: null },
    }));
    isAutoImportDueMock = vi.fn(() => true);
    runAllAutoImportsMock = vi.fn(async () => ({ busy: false, at: "2026-01-01T00:00:00.000Z", providers: [] }));
    runAllHealthSweepsMock = vi.fn(async () => ({ at: "2026-01-01T00:00:00.000Z", providers: [] }));

    vi.doMock(dbModulePath, () => ({ getSettings: getSettingsMock }));
    vi.doMock(autoImportModulePath, () => ({
      isAutoImportDue: isAutoImportDueMock,
      runAllAutoImports: runAllAutoImportsMock,
    }));
    vi.doMock(dailyModulePath, () => ({
      runAllHealthSweeps: runAllHealthSweepsMock,
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock(dbModulePath);
    vi.doUnmock(autoImportModulePath);
    vi.doUnmock(dailyModulePath);
    vi.resetModules();
  });

  async function fresh() {
    vi.resetModules();
    return import("../../src/lib/modelImport/scheduler.js");
  }

  it("does nothing before the startup delay elapses", async () => {
    const mod = await fresh();
    mod.startAutoModelImport({ tickMs: 10_000, startupDelayMs: 500 });

    await vi.advanceTimersByTimeAsync(100);
    expect(getSettingsMock).not.toHaveBeenCalled();

    mod.stopAutoModelImport();
  });

  it("runs a sweep after the startup delay when due", async () => {
    const mod = await fresh();
    mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 });

    await vi.advanceTimersByTimeAsync(500);

    expect(getSettingsMock).toHaveBeenCalledTimes(1);
    expect(isAutoImportDueMock).toHaveBeenCalledTimes(1);
    expect(runAllAutoImportsMock).toHaveBeenCalledTimes(1);

    mod.stopAutoModelImport();
  });

  it("skips runAllAutoImports when isAutoImportDue says no", async () => {
    isAutoImportDueMock.mockReturnValue(false);
    const mod = await fresh();
    mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 });

    await vi.advanceTimersByTimeAsync(500);

    expect(getSettingsMock).toHaveBeenCalledTimes(1);
    expect(runAllAutoImportsMock).not.toHaveBeenCalled();

    mod.stopAutoModelImport();
  });

  it("never throws out of a tick even when getSettings rejects", async () => {
    getSettingsMock.mockRejectedValue(new Error("db down"));
    const mod = await fresh();
    mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 });

    // The tick's own try/catch must swallow the rejection — advancing timers
    // must not itself throw or leave an unhandled rejection.
    await vi.advanceTimersByTimeAsync(500);
    expect(runAllAutoImportsMock).not.toHaveBeenCalled();

    mod.stopAutoModelImport();
  });

  it("is idempotent: a second start before stop is a no-op, and unrefs both timers", async () => {
    const mod = await fresh();
    expect(mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 })).toBe(true);
    expect(mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 })).toBe(false);
    expect(vi.getTimerCount()).toBe(2); // startup timeout + interval

    mod.stopAutoModelImport();
    expect(vi.getTimerCount()).toBe(0);

    expect(mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 })).toBe(true);
    mod.stopAutoModelImport();
  });

  it("runs health after import when both are due (import → health order)", async () => {
    const order = [];
    runAllAutoImportsMock.mockImplementation(async () => { order.push("import"); return { busy: false, providers: [] }; });
    runAllHealthSweepsMock.mockImplementation(async () => { order.push("health"); return { providers: [] }; });
    getSettingsMock.mockResolvedValue({
      autoModelImport: { enabled: true, hour: 4, lastRunAt: null, lastResult: null },
      autoModelHealth: { enabled: true, lastRunAt: null, lastResult: null },
    });
    const mod = await fresh();
    mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    expect(order).toEqual(["import", "health"]);
    mod.stopAutoModelImport();
  });

  it("waits for the configured hour before the daily health sweep", async () => {
    vi.setSystemTime(new Date(2026, 0, 1, 3, 59));
    isAutoImportDueMock.mockReturnValue(false);
    getSettingsMock.mockResolvedValue({
      autoModelImport: { enabled: false, hour: 4 },
      autoModelHealth: { enabled: true, lastRunAt: null },
    });
    const mod = await fresh();
    mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    expect(runAllHealthSweepsMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runAllHealthSweepsMock).toHaveBeenCalledTimes(1);
    mod.stopAutoModelImport();
  });

  it("runs health even when auto-import is disabled", async () => {
    isAutoImportDueMock.mockReturnValue(false);
    getSettingsMock.mockResolvedValue({
      autoModelImport: { enabled: false, hour: 4, lastRunAt: null, lastResult: null },
      autoModelHealth: { enabled: true, lastRunAt: null, lastResult: null },
    });
    const mod = await fresh();
    mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    expect(runAllAutoImportsMock).not.toHaveBeenCalled();
    expect(runAllHealthSweepsMock).toHaveBeenCalledTimes(1);
    mod.stopAutoModelImport();
  });

  it("overlapping ticks run once (ticking guard)", async () => {
    let releaseImport;
    const gate = new Promise((resolve) => { releaseImport = resolve; });
    runAllAutoImportsMock.mockImplementation(async () => { await gate; return { busy: false, providers: [] }; });
    const mod = await fresh();
    mod.startAutoModelImport({ tickMs: 1_000, startupDelayMs: 500 });
    await vi.advanceTimersByTimeAsync(500); // first tick starts, import hangs
    await vi.advanceTimersByTimeAsync(1_000); // interval fires mid-tick → skipped
    expect(runAllAutoImportsMock).toHaveBeenCalledTimes(1);
    releaseImport();
    await vi.advanceTimersByTimeAsync(0);
    mod.stopAutoModelImport();
  });

  it("does not arm timers during next build (NEXT_PHASE=phase-production-build)", async () => {
    const originalPhase = process.env.NEXT_PHASE;
    try {
      process.env.NEXT_PHASE = "phase-production-build";
      const mod = await fresh();
      expect(mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 })).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      if (originalPhase !== undefined) {
        process.env.NEXT_PHASE = originalPhase;
      } else {
        delete process.env.NEXT_PHASE;
      }
    }
  });
});
