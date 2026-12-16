// Task 10 — admin routes (guard-enforced like the import routes:
// /api/providers and /api/models are in dashboardGuard PROTECTED_API_PATHS).
// POST streams NDJSON, holds the provider lease, persists lastRunAt/
// lastResult even when the sweep throws, and maps a held lease to 409.

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  rules: {},
  settings: { enabled: false, lastRunAt: null, lastResult: null },
  saveRuleCalls: [],
  saveSettingsCalls: [],
  acquireOk: true,
  acquired: [],
  released: [],
  sweepArgs: null,
  sweepImpl: null,
}));

vi.mock("@/lib/auth/dashboardSession.js", () => ({
  verifyDashboardAuthToken: async (token) => token === "valid-admin-token",
}));
vi.mock("@/lib/modelHealth/rules.js", () => ({
  getHealthRule: async (providerId) => h.rules[providerId] ?? null,
  saveHealthRule: async (providerId, { enabled }) => {
    h.saveRuleCalls.push({ providerId, enabled });
    const rule = { enabled: enabled === true, updatedAt: "2026-12-16T10:00:00.000Z" };
    h.rules[providerId] = rule;
    return rule;
  },
  getHealthSettings: async () => ({ ...h.settings }),
  saveHealthSettings: async (patch) => {
    h.saveSettingsCalls.push(patch);
    if (Object.hasOwn(patch, "enabled")) h.settings.enabled = patch.enabled === true;
    if (Object.hasOwn(patch, "lastRunAt")) h.settings.lastRunAt = patch.lastRunAt;
    if (Object.hasOwn(patch, "lastResult")) h.settings.lastResult = patch.lastResult;
    return { ...h.settings };
  },
}));
vi.mock("@/lib/modelHealth/sweep.js", () => ({
  runModelHealthSweep: async (args) => {
    h.sweepArgs = args;
    return h.sweepImpl(args);
  },
}));
vi.mock("@/lib/db/index.js", () => ({
  acquireProviderLease: async (providerId, owner) => {
    h.acquired.push({ providerId, owner });
    return h.acquireOk;
  },
  releaseProviderLease: async (providerId, owner) => {
    h.released.push({ providerId, owner });
  },
}));

const health = await import("@/app/api/providers/[providerId]/health/route.js");
const settingsRoute = await import("@/app/api/models/health-settings/route.js");

const params = (providerId) => ({ params: Promise.resolve({ providerId }) });
const jsonReq = (method, body) => new Request("http://localhost/test", {
  method, headers: { "content-type": "application/json", cookie: "auth_token=valid-admin-token" }, body: JSON.stringify(body),
});

beforeEach(() => {
  h.rules = {};
  h.settings = { enabled: false, lastRunAt: null, lastResult: null };
  h.saveRuleCalls = [];
  h.saveSettingsCalls = [];
  h.acquireOk = true;
  h.acquired = [];
  h.released = [];
  h.sweepArgs = null;
  h.sweepImpl = async (args) => {
    args.onEvent({ type: "start", total: 1 });
    const result = { providerId: "cline", storageAlias: "cline", status: "applied", ok: ["m1"], removed: [], disabled: [], suspects: [], inconclusive: [], untestable: [], combosChanged: [], combosSkipped: [], aliasesRemoved: [] };
    args.onEvent({ type: "done", result });
    return result;
  };
});

describe("GET/PUT /api/providers/[providerId]/health", () => {
  it("GET returns { rule: null, settings } before any rule is saved", async () => {
    const res = await health.GET(new Request("http://localhost/x", { headers: { cookie: "auth_token=valid-admin-token" } }), params("cline"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rule).toBeNull();
    expect(body.settings).toMatchObject({ enabled: false });
  });

  it("PUT {enabled:true} saves and returns the rule", async () => {
    const res = await health.PUT(jsonReq("PUT", { enabled: true }), params("cline"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ rule: { enabled: true } });
    expect(h.saveRuleCalls).toEqual([{ providerId: "cline", enabled: true }]);
  });

  it("PUT with non-boolean enabled → 400, nothing saved", async () => {
    const res = await health.PUT(jsonReq("PUT", { enabled: "yes" }), params("cline"));
    expect(res.status).toBe(400);
    expect(h.saveRuleCalls).toEqual([]);
  });
});

describe("POST /api/providers/[providerId]/health (NDJSON sweep)", () => {
  it("busy lease → 409 {error:'busy'}, sweep not called", async () => {
    h.acquireOk = false;
    const res = await health.POST(new Request("http://localhost/x", { method: "POST", headers: { cookie: "auth_token=valid-admin-token" } }), params("cline"));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "already_running" });
    expect(h.sweepArgs).toBeNull();
  });

  it("streams events, releases the lease it acquired, persists lastRunAt/lastResult", async () => {
    const res = await health.POST(new Request("http://localhost/x", { method: "POST", headers: { cookie: "auth_token=valid-admin-token" } }), params("cline"));
    expect(res.status).toBe(200);
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ type: "start", total: 1 });
    expect(lines.at(-1)).toMatchObject({ type: "done", result: { status: "applied" } });
    expect(h.sweepArgs).toMatchObject({ providerId: "cline", mode: "manual" });
    expect(h.sweepArgs.leaseOwner).toMatch(/^health-manual:/);
    expect(h.sweepArgs.signal).toBeInstanceOf(AbortSignal);
    expect(h.acquired).toHaveLength(1);
    expect(h.released).toEqual([{ providerId: "cline", owner: h.sweepArgs.leaseOwner }]);
    expect(h.saveSettingsCalls).toHaveLength(1);
    expect(h.saveSettingsCalls[0].lastRunAt).toBeTypeOf("string");
    expect(h.saveSettingsCalls[0].lastResult).toMatchObject({ status: "applied" });
  });

  it("sweep throw → settings still saved with error result, lease released, stream closes with done", async () => {
    h.sweepImpl = async () => { throw new Error("boom SECRET"); };
    const res = await health.POST(new Request("http://localhost/x", { method: "POST", headers: { cookie: "auth_token=valid-admin-token" } }), params("cline"));
    const text = await res.text();
    expect(text).not.toContain("SECRET");
    const lines = text.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.at(-1)).toMatchObject({ type: "done", result: { status: "error" } });
    expect(h.saveSettingsCalls[0].lastResult).toMatchObject({ status: "error" });
    expect(h.released).toHaveLength(1);
  });
});

describe("/api/models/health-settings", () => {
  it("GET returns the settings", async () => {
    const res = await settingsRoute.GET(new Request("http://localhost/x", { headers: { cookie: "auth_token=valid-admin-token" } }));
    expect(await res.json()).toMatchObject({ enabled: false, lastRunAt: null, lastResult: null });
  });

  it("PUT {enabled:true} saves and returns settings; bad body → 400", async () => {
    const ok = await settingsRoute.PUT(jsonReq("PUT", { enabled: true }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ enabled: true });
    const bad = await settingsRoute.PUT(jsonReq("PUT", { enabled: 1 }));
    expect(bad.status).toBe(400);
  });
});
