// Task 12 — daily health routine: isDailyRunDue, runAllHealthSweeps
// (src/lib/modelHealth/daily.js), and the settings PATCH strip for
// autoModelHealth / autoModelHealthRules.
import { describe, it, expect, vi, beforeEach } from "vitest";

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

const localDb = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
}));
vi.mock("@/lib/localDb", () => localDb);
vi.mock("@/dashboardGuard", () => ({ requireDashboardApiAccess: async () => null }));
vi.mock("@/lib/auth/requireDashboardAdmin.js", () => ({ requireDashboardAdmin: async () => true }));
vi.mock("@/lib/network/outboundProxy", () => ({ applyOutboundProxyEnv: vi.fn() }));
vi.mock("open-sse/services/combo.js", () => ({ resetComboRotation: vi.fn() }));

const { isDailyRunDue } = await import("@/lib/modelImport/dailyDue.js");
const { isAutoImportDue } = await import("@/lib/modelImport/autoImport.js");
const { runAllHealthSweeps } = await import("@/lib/modelHealth/daily.js");
const { PATCH } = await import("@/app/api/settings/route.js");

// ---------------------------------------------------------------------------
// isDailyRunDue — shared due-check (hour passed separately)
// ---------------------------------------------------------------------------
describe("isDailyRunDue", () => {
  it("is false when disabled", () => {
    expect(isDailyRunDue({ enabled: false, lastRunAt: null }, 4, new Date(2026, 0, 1, 10, 0))).toBe(false);
  });

  it("is false before the configured hour", () => {
    expect(isDailyRunDue({ enabled: true, lastRunAt: null }, 4, new Date(2026, 0, 1, 3, 59))).toBe(false);
  });

  it("is false when already run today (same local day)", () => {
    const cfg = { enabled: true, lastRunAt: new Date(2026, 0, 1, 5, 0).toISOString() };
    expect(isDailyRunDue(cfg, 4, new Date(2026, 0, 1, 20, 0))).toBe(false);
  });

  it("is true once the local day rolled over", () => {
    const cfg = { enabled: true, lastRunAt: new Date(2026, 0, 1, 5, 0).toISOString() };
    expect(isDailyRunDue(cfg, 4, new Date(2026, 0, 2, 4, 0))).toBe(true);
  });

  it("is true at the hour when lastRunAt is null", () => {
    expect(isDailyRunDue({ enabled: true, lastRunAt: null }, 4, new Date(2026, 0, 1, 4, 0))).toBe(true);
  });

  it("clamps an invalid hour to the default (4)", () => {
    for (const bad of [-1, 24, 3.5, NaN, "4", null, undefined]) {
      expect(isDailyRunDue({ enabled: true, lastRunAt: null }, bad, new Date(2026, 0, 1, 3, 59))).toBe(false);
      expect(isDailyRunDue({ enabled: true, lastRunAt: null }, bad, new Date(2026, 0, 1, 4, 0))).toBe(true);
    }
  });

  it("isAutoImportDue agrees with isDailyRunDue (delegation)", () => {
    const cases = [
      [{ enabled: true, hour: 4, lastRunAt: null }, new Date(2026, 0, 1, 4, 0)],
      [{ enabled: true, hour: 4, lastRunAt: new Date(2026, 0, 1, 5, 0).toISOString() }, new Date(2026, 0, 1, 20, 0)],
      [{ enabled: false, hour: 4, lastRunAt: null }, new Date(2026, 0, 1, 10, 0)],
      [{ enabled: true, hour: 9, lastRunAt: null }, new Date(2026, 0, 1, 8, 0)],
    ];
    for (const [cfg, now] of cases) {
      expect(isAutoImportDue(cfg, now)).toBe(isDailyRunDue(cfg, cfg.hour, now));
    }
  });
});

// ---------------------------------------------------------------------------
// runAllHealthSweeps
// ---------------------------------------------------------------------------
describe("runAllHealthSweeps", () => {
  const appliedResult = (providerId) => ({
    providerId,
    storageAlias: providerId,
    status: "applied",
    ok: ["m0"],
    removed: [{ id: "m1", reasonCode: "model_not_found", status: 404 }],
    disabled: [{ id: "m2", reasonCode: "not_in_plan", status: 403 }],
    suspects: [{ id: "m3", verdict: "disable", reasonCode: "not_in_plan" }],
    inconclusive: [{ id: "m4", reasonCode: "unknown", status: null }],
    untestable: [],
    combosChanged: [],
    combosSkipped: [],
    aliasesRemoved: [],
  });

  function makeDeps(over = {}) {
    const saved = [];
    const released = [];
    const deps = {
      getHealthSettings: async () => ({ enabled: true, lastRunAt: "2020-01-01T00:00:00.000Z", lastResult: null }),
      saveHealthSettings: async (patch) => { saved.push(patch); return patch; },
      listHealthRules: async () => ({ cline: { enabled: true }, off: { enabled: false } }),
      acquireProviderLease: async () => true,
      releaseProviderLease: async (providerId, owner) => { released.push({ providerId, owner }); },
      runModelHealthSweep: async ({ providerId }) => appliedResult(providerId),
      now: () => new Date("2026-12-16T04:00:00.000Z"),
      ...over,
    };
    return { deps, saved, released };
  }

it("request abort is passed to each sweep and never advances lastRunAt", async () => {
    const seen = [];
    const { deps, saved } = makeDeps({
      runModelHealthSweep: async (args) => { seen.push(args); return { ...appliedResult(args.providerId), status: "cancelled" }; },
    });
    const controller = new AbortController();
    const result = await runAllHealthSweeps(deps, { signal: controller.signal });
    expect(seen).toHaveLength(1);
    expect(seen[0].signal).toBe(controller.signal);
    expect(result.providers[0].status).toBe("cancelled");
    expect(saved.at(-1).lastRunAt).toBe("2020-01-01T00:00:00.000Z");
  });

  it("already-aborted signal sweeps nothing and keeps lastRunAt", async () => {
    let calls = 0;
    const { deps, saved } = makeDeps({
      runModelHealthSweep: async () => { calls += 1; return appliedResult("cline"); },
    });
    const controller = new AbortController();
    controller.abort();
    const result = await runAllHealthSweeps(deps, { signal: controller.signal });
    expect(calls).toBe(0);
    expect(result.providers).toEqual([]);
    expect(saved.at(-1).lastRunAt).toBe("2020-01-01T00:00:00.000Z");
  });

  it("sweeps each enabled rule sequentially with a health-daily lease, released in finally", async () => {
    const order = [];
    const { deps, saved, released } = makeDeps({
      runModelHealthSweep: async ({ providerId, leaseOwner }) => {
        order.push(providerId);
        expect(leaseOwner).toMatch(/^health-daily:/);
        return appliedResult(providerId);
      },
    });
    const result = await runAllHealthSweeps(deps);
    expect(result.busy).toBeUndefined();
    expect(order).toEqual(["cline"]);
    expect(result.providers).toEqual([
      { providerId: "cline", status: "applied", removed: 1, disabled: 1, suspects: ["m3"], review: 0, reviewPending: 0, inconclusive: 1 },
    ]);
    expect(released).toHaveLength(1);
    expect(released[0].providerId).toBe("cline");
    expect(saved.at(-1).lastRunAt).toBe("2026-12-16T04:00:00.000Z");
    expect(saved.at(-1).lastResult).toEqual({ at: "2026-12-16T04:00:00.000Z", providers: result.providers });
  });

  it("lease busy for one provider → status busy, others still run", async () => {
    const { deps } = makeDeps({
      listHealthRules: async () => ({ busyone: { enabled: true }, cline: { enabled: true } }),
      acquireProviderLease: async (providerId) => providerId !== "busyone",
    });
    const result = await runAllHealthSweeps(deps);
    expect(result.providers[0]).toMatchObject({ providerId: "busyone", status: "busy" });
    expect(result.providers[1]).toMatchObject({ providerId: "cline", status: "applied" });
  });

  it("one provider throwing → error/sweep_failed, next provider still runs, lease released", async () => {
    const { deps, released } = makeDeps({
      listHealthRules: async () => ({ bad: { enabled: true }, cline: { enabled: true } }),
      runModelHealthSweep: async ({ providerId }) => {
        if (providerId === "bad") throw new Error("upstream SECRET_RAW_TEXT");
        return appliedResult(providerId);
      },
    });
    const result = await runAllHealthSweeps(deps);
    expect(result.providers[0]).toMatchObject({ providerId: "bad", status: "error", abortReason: "sweep_failed" });
    expect(result.providers[1]).toMatchObject({ providerId: "cline", status: "applied" });
    expect(released.map((r) => r.providerId).sort()).toEqual(["bad", "cline"]);
    expect(JSON.stringify(result)).not.toContain("SECRET_RAW_TEXT");
  });

  it("every provider aborted/no_accounts/busy/error → lastRunAt unchanged", async () => {
    const { deps, saved } = makeDeps({
      runModelHealthSweep: async ({ providerId }) => ({ ...appliedResult(providerId), status: "aborted", abortReason: "quota" }),
    });
    await runAllHealthSweeps(deps);
    expect(saved.at(-1).lastRunAt).toBe("2020-01-01T00:00:00.000Z");
    expect(saved.at(-1).lastResult.providers).toHaveLength(1);
  });

  it("persisted lastResult carries codes/counts/ids only — no free text", async () => {
    const { deps, saved } = makeDeps({
      runModelHealthSweep: async ({ providerId }) => ({
        ...appliedResult(providerId),
        removed: [{ id: "m1", reasonCode: "model_not_found", status: 404, message: "SENTINEL_SECRET_123 does not exist" }],
      }),
    });
    const result = await runAllHealthSweeps(deps);
    const persisted = JSON.stringify(saved.at(-1).lastResult);
    expect(persisted).not.toContain("SENTINEL_SECRET_123");
    expect(persisted).not.toContain("does not exist");
    expect(JSON.stringify(result)).not.toContain("SENTINEL_SECRET_123");
  });

  it("single-flight: a concurrent call returns { busy: true }", async () => {
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const { deps } = makeDeps({
      runModelHealthSweep: async ({ providerId }) => { await gate; return appliedResult(providerId); },
    });
    const first = runAllHealthSweeps(deps);
    const second = await runAllHealthSweeps(deps);
    expect(second).toEqual({ busy: true });
    releaseGate();
    expect((await first).busy).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Settings PATCH strip: autoModelHealth / autoModelHealthRules are owned by
// /api/models/health/auto — the generic PATCH must not overwrite them.
// ---------------------------------------------------------------------------
describe("PATCH /api/settings strips health keys", () => {
  beforeEach(() => {
    localDb.getSettings.mockResolvedValue({ requireLogin: true });
    localDb.updateSettings.mockImplementation(async (patch) => ({ requireLogin: true, ...patch }));
  });

  it("autoModelHealth and autoModelHealthRules in the body never reach updateSettings", async () => {
    const res = await PATCH(new Request("http://localhost/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requireLogin: false,
        autoModelHealth: { enabled: true, lastRunAt: "2099-01-01T00:00:00.000Z" },
        autoModelHealthRules: { cline: { enabled: true } },
      }),
    }));
    expect(res.status).toBe(200);
    const patchArg = localDb.updateSettings.mock.calls.at(-1)[0];
    expect(patchArg).not.toHaveProperty("autoModelHealth");
    expect(patchArg).not.toHaveProperty("autoModelHealthRules");
    expect(patchArg.requireLogin).toBe(false);
  });
});
