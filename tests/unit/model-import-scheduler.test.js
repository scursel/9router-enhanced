// Task 13 — daily sweep wiring: autoImport.js now runs the Task 9 sweep in
// daily mode under the persisted provider lease (health rules/settings),
// keeping runAllAutoImports' { busy } single-flight semantics. The old
// import-only auto-import (onlyNew/live-first/orphan reaping) is gone.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  isAutoImportDue,
  runAutoImportForProvider,
  runAllAutoImports,
} from "../../src/lib/modelImport/autoImport.js";

// ---------------------------------------------------------------------------
// isAutoImportDue — pure predicate (unchanged)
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
// runAutoImportForProvider — daily sweep under lease
// ---------------------------------------------------------------------------
describe("runAutoImportForProvider (daily sweep)", () => {
  const sweepResult = (over = {}) => ({
    status: "applied", removed: [{ id: "m1" }], disabled: [], suspects: [{ id: "m2" }], ...over,
  });

  it("acquires a health-daily lease, runs the sweep in daily mode, releases", async () => {
    const acquireProviderLease = vi.fn(async () => true);
    const releaseProviderLease = vi.fn(async () => {});
    const runModelHealthSweep = vi.fn(async () => sweepResult());
    const result = await runAutoImportForProvider("cline", { enabled: true }, {
      acquireProviderLease, releaseProviderLease, runModelHealthSweep,
    });
    expect(acquireProviderLease).toHaveBeenCalledWith("cline", expect.stringMatching(/^health-daily:/), expect.any(Number));
    const owner = acquireProviderLease.mock.calls[0][1];
    expect(runModelHealthSweep).toHaveBeenCalledWith({ providerId: "cline", mode: "daily", leaseOwner: owner });
    expect(releaseProviderLease).toHaveBeenCalledWith("cline", owner);
    expect(result).toEqual({ providerId: "cline", status: "applied", removed: 1, disabled: 0, suspects: 1 });
  });

  it("lease busy → status busy, sweep not called", async () => {
    const runModelHealthSweep = vi.fn();
    const result = await runAutoImportForProvider("cline", { enabled: true }, {
      acquireProviderLease: async () => false,
      releaseProviderLease: async () => {},
      runModelHealthSweep,
    });
    expect(result).toEqual({ providerId: "cline", status: "busy" });
    expect(runModelHealthSweep).not.toHaveBeenCalled();
  });

  it("sweep throw → status error with no raw message in the result", async () => {
    const result = await runAutoImportForProvider("cline", { enabled: true }, {
      acquireProviderLease: async () => true,
      releaseProviderLease: async () => {},
      runModelHealthSweep: async () => { throw new Error("db exploded SECRET_RAW"); },
    });
    expect(result).toEqual({ providerId: "cline", status: "error" });
    expect(JSON.stringify(result)).not.toContain("SECRET_RAW");
  });
});

// ---------------------------------------------------------------------------
// runAllAutoImports
// ---------------------------------------------------------------------------
describe("runAllAutoImports (daily health sweep)", () => {
  it("runs enabled health rules only and persists lastRunAt/lastResult via health settings", async () => {
    const saved = [];
    const runModelHealthSweep = vi.fn(async (args) => ({
      status: "applied", removed: [], disabled: [], suspects: [],
      providerId: args.providerId,
    }));
    const result = await runAllAutoImports({
      listHealthRules: async () => ({ good: { enabled: true }, off: { enabled: false } }),
      getHealthSettings: async () => ({ enabled: true, lastRunAt: null, lastResult: null }),
      saveHealthSettings: async (patch) => { saved.push(patch); return patch; },
      runModelHealthSweep,
      acquireProviderLease: async () => true,
      releaseProviderLease: async () => {},
    });
    expect(result.busy).toBe(false);
    expect(runModelHealthSweep).toHaveBeenCalledTimes(1);
    expect(result.providers).toEqual([
      { providerId: "good", status: "applied", removed: 0, disabled: 0, suspects: 0 },
    ]);
    expect(saved).toHaveLength(1);
    expect(saved[0].lastRunAt).toBe(result.at);
    expect(saved[0].lastResult).toEqual({ at: result.at, providers: result.providers });
  });

  it("global health settings disabled → nothing runs", async () => {
    const runModelHealthSweep = vi.fn();
    const result = await runAllAutoImports({
      listHealthRules: async () => ({ good: { enabled: true } }),
      getHealthSettings: async () => ({ enabled: false, lastRunAt: null, lastResult: null }),
      saveHealthSettings: async (patch) => patch,
      runModelHealthSweep,
      acquireProviderLease: async () => true,
      releaseProviderLease: async () => {},
    });
    expect(result.providers).toEqual([]);
    expect(runModelHealthSweep).not.toHaveBeenCalled();
  });

  it("all providers errored → lastRunAt unchanged, lastResult still persisted", async () => {
    const saved = [];
    const result = await runAllAutoImports({
      listHealthRules: async () => ({ bad: { enabled: true } }),
      getHealthSettings: async () => ({ enabled: true, lastRunAt: "2020-01-01T00:00:00.000Z", lastResult: null }),
      saveHealthSettings: async (patch) => { saved.push(patch); return patch; },
      runModelHealthSweep: async () => { throw new Error("down SECRET"); },
      acquireProviderLease: async () => true,
      releaseProviderLease: async () => {},
    });
    expect(result.providers).toEqual([{ providerId: "bad", status: "error" }]);
    expect(saved[0].lastRunAt).toBe("2020-01-01T00:00:00.000Z");
    expect(JSON.stringify(saved)).not.toContain("SECRET");
  });

  it("single-flight: a call made while a sweep is in progress returns {busy: true}", async () => {
    let releaseFirst;
    const gate = new Promise((resolve) => { releaseFirst = resolve; });
    const deps = {
      listHealthRules: async () => { await gate; return {}; },
      getHealthSettings: async () => ({ enabled: true, lastRunAt: null, lastResult: null }),
      saveHealthSettings: async (patch) => patch,
    };
    const first = runAllAutoImports(deps);
    const second = runAllAutoImports(deps);
    await expect(second).resolves.toEqual({ busy: true });
    releaseFirst();
    expect((await first).busy).toBe(false);
    const third = await runAllAutoImports({ ...deps, listHealthRules: async () => ({}) });
    expect(third.busy).toBe(false);
  });

  it("collaborator throw → { busy: false, error: 'sweep_failed' } with no raw text, lock released", async () => {
    const first = await runAllAutoImports({
      listHealthRules: async () => { throw new Error("db unreachable SECRET"); },
      getHealthSettings: async () => ({ enabled: true, lastRunAt: null, lastResult: null }),
      saveHealthSettings: async (patch) => patch,
    });
    expect(first).toEqual({ busy: false, error: "sweep_failed" });
    const second = await runAllAutoImports({
      listHealthRules: async () => ({}),
      getHealthSettings: async () => ({ enabled: true, lastRunAt: null, lastResult: null }),
      saveHealthSettings: async (patch) => patch,
    });
    expect(second.busy).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// scheduler.js — startAutoModelImport / stopAutoModelImport
// ---------------------------------------------------------------------------
describe("startAutoModelImport / stopAutoModelImport", () => {
  const rulesModulePath = "../../src/lib/modelHealth/rules.js";
  const autoImportModulePath = "../../src/lib/modelImport/autoImport.js";

  let getHealthSettingsMock;
  let isAutoImportDueMock;
  let runAllAutoImportsMock;

  beforeEach(() => {
    vi.useFakeTimers();
    getHealthSettingsMock = vi.fn(async () => ({ enabled: true, lastRunAt: null, lastResult: null }));
    isAutoImportDueMock = vi.fn(() => true);
    runAllAutoImportsMock = vi.fn(async () => ({ busy: false, at: "2026-01-01T00:00:00.000Z", providers: [] }));

    vi.doMock(rulesModulePath, () => ({ getHealthSettings: getHealthSettingsMock }));
    vi.doMock(autoImportModulePath, () => ({
      isAutoImportDue: isAutoImportDueMock,
      runAllAutoImports: runAllAutoImportsMock,
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock(rulesModulePath);
    vi.doUnmock(autoImportModulePath);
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
    expect(getHealthSettingsMock).not.toHaveBeenCalled();
    mod.stopAutoModelImport();
  });

  it("runs a sweep after the startup delay when due", async () => {
    const mod = await fresh();
    mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    expect(getHealthSettingsMock).toHaveBeenCalledTimes(1);
    expect(isAutoImportDueMock).toHaveBeenCalledTimes(1);
    expect(runAllAutoImportsMock).toHaveBeenCalledTimes(1);
    mod.stopAutoModelImport();
  });

  it("skips runAllAutoImports when isAutoImportDue says no", async () => {
    isAutoImportDueMock.mockReturnValue(false);
    const mod = await fresh();
    mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    expect(getHealthSettingsMock).toHaveBeenCalledTimes(1);
    expect(runAllAutoImportsMock).not.toHaveBeenCalled();
    mod.stopAutoModelImport();
  });

  it("never throws out of a tick even when getHealthSettings rejects", async () => {
    getHealthSettingsMock.mockRejectedValue(new Error("db down"));
    const mod = await fresh();
    mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    expect(runAllAutoImportsMock).not.toHaveBeenCalled();
    mod.stopAutoModelImport();
  });

  it("is idempotent: a second start before stop is a no-op, and unrefs both timers", async () => {
    const mod = await fresh();
    expect(mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 })).toBe(true);
    expect(mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 })).toBe(false);
    expect(vi.getTimerCount()).toBe(2);
    mod.stopAutoModelImport();
    expect(vi.getTimerCount()).toBe(0);
    expect(mod.startAutoModelImport({ tickMs: 60_000, startupDelayMs: 500 })).toBe(true);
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
