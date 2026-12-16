// Task 10 Step 1 — requireDashboardAdmin + admin-only mutation routes.
// The dashboardGuard lets ordinary API keys / the CLI token through /api/*;
// sweep and import mutations additionally require a verified dashboard
// session cookie (or the strict local no-login branch).

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";

const h = vi.hoisted(() => ({
  settings: { requireLogin: true },
  acquireOk: true,
  acquired: [],
  released: [],
  onAcquire: null,
  sweepArgs: null,
  sweepImpl: null,
  rules: {},
  healthSettings: { enabled: false, lastRunAt: null, lastResult: null },
  saveRuleCalls: [],
  saveSettingsCalls: [],
  removed: [],
  suspectsMap: {},
  reviewEntries: [],
}));

vi.mock("@/lib/auth/dashboardSession.js", () => ({
  verifyDashboardAuthToken: async (token) => token === "valid-admin-token",
}));
vi.mock("@/lib/db/index.js", () => ({
  getSettings: async () => ({ ...h.settings }),
  acquireProviderLease: async (providerId, owner) => {
    h.acquired.push({ providerId, owner });
    if (h.onAcquire) h.onAcquire();
    return h.acquireOk;
  },
  releaseProviderLease: async (providerId, owner) => {
    h.released.push({ providerId, owner });
  },
  getRemovedModels: async () => h.removed,
  getSuspects: async () => h.suspectsMap,
  getReviewEntries: async () => h.reviewEntries || [],
}));
vi.mock("@/lib/modelHealth/rules.js", () => ({
  listHealthRules: async () => ({ ...h.rules }),
  getHealthRule: async (providerId) => h.rules[providerId] ?? null,
  saveHealthRule: async (providerId, { enabled }) => {
    h.saveRuleCalls.push({ providerId, enabled });
    const rule = { enabled: enabled === true, updatedAt: "2026-12-16T10:00:00.000Z" };
    h.rules[providerId] = rule;
    return rule;
  },
  getHealthSettings: async () => ({ ...h.healthSettings }),
  saveHealthSettings: async (patch) => {
    h.saveSettingsCalls.push(patch);
    Object.assign(h.healthSettings, patch);
    return { ...h.healthSettings };
  },
}));
vi.mock("@/lib/modelHealth/sweep.js", () => ({
  runModelHealthSweep: async (args) => {
    h.sweepArgs = args;
    return h.sweepImpl(args);
  },
}));

const { requireDashboardAdmin } = await import("@/lib/auth/requireDashboardAdmin.js");
const health = await import("@/app/api/models/health/[providerId]/route.js");
const healthRule = await import("@/app/api/models/health/[providerId]/rule/route.js");
const healthAuto = await import("@/app/api/models/health/auto/route.js");

const ADMIN = { cookie: "auth_token=valid-admin-token" };
const LOCAL = { "x-9r-peer-token": "peer-secret", "x-9r-real-ip": "127.0.0.1" };
const params = (providerId) => ({ params: Promise.resolve({ providerId }) });
const req = (headers = {}, url = "http://localhost/api/models/health/cline", method = "POST") =>
  new Request(url, { method, headers });

// undici's Request does not surface the URL's Host via headers.get("host")
// (the real server request does), so local-branch cases use a minimal
// request-shaped object with an explicit Host header.
const fakeReq = (headers = {}, url = "http://localhost/api/x") => ({
  headers: new Headers(headers),
  url,
  cookies: { get: () => undefined },
});

const originalPeerToken = process.env.NINEROUTER_PEER_TOKEN;
beforeEach(() => {
  h.settings = { requireLogin: true };
  h.acquireOk = true;
  h.acquired = [];
  h.released = [];
  h.onAcquire = null;
  h.sweepArgs = null;
  h.rules = {};
  h.healthSettings = { enabled: false, lastRunAt: null, lastResult: null };
  h.saveRuleCalls = [];
  h.saveSettingsCalls = [];
  h.removed = [];
  h.suspectsMap = {};
  process.env.NINEROUTER_PEER_TOKEN = "peer-secret";
  vi.unstubAllEnvs();
  h.sweepImpl = async (args) => {
    args.onEvent({ type: "start", total: 1 });
    const result = { providerId: "cline", storageAlias: "cline", status: "applied", ok: ["m1"], removed: [], disabled: [], suspects: [], inconclusive: [], untestable: [], combosChanged: [], combosSkipped: [], aliasesRemoved: [] };
    args.onEvent({ type: "done", result });
    return result;
  };
});
afterAll(() => {
  if (originalPeerToken === undefined) delete process.env.NINEROUTER_PEER_TOKEN;
  else process.env.NINEROUTER_PEER_TOKEN = originalPeerToken;
  vi.unstubAllEnvs();
});

describe("requireDashboardAdmin", () => {
  it("valid auth_token cookie → true", async () => {
    expect(await requireDashboardAdmin(req(ADMIN))).toBe(true);
  });

  it.each([
    ["Bearer api key", { Authorization: "Bearer sk-test" }],
    ["x-api-key", { "x-api-key": "sk-test" }],
    ["x-goog-api-key", { "x-goog-api-key": "sk-test" }],
    ["CLI token only", { "x-9r-cli-token": "whatever" }],
  ])("%s → false", async (_label, headers) => {
    expect(await requireDashboardAdmin(req(headers))).toBe(false);
  });

  it("?key= query param → false even on the local branch", async () => {
    h.settings = { requireLogin: false };
    expect(await requireDashboardAdmin(fakeReq({ ...LOCAL, host: "localhost" }, "http://localhost/api/x?key=abc123"))).toBe(false);
  });

  it("requireLogin:false + x-9r-via-proxy → false", async () => {
    h.settings = { requireLogin: false };
    expect(await requireDashboardAdmin(fakeReq({ ...LOCAL, host: "localhost", "x-9r-via-proxy": "1" }))).toBe(false);
  });

  it("requireLogin:false + remote peer → false", async () => {
    h.settings = { requireLogin: false };
    const remote = { "x-9r-peer-token": "peer-secret", "x-9r-real-ip": "203.0.113.9", host: "example.com" };
    expect(await requireDashboardAdmin(fakeReq(remote, "http://example.com/api/x"))).toBe(false);
  });

  it("spoofed Host: localhost from non-loopback peer (production) → false", async () => {
    h.settings = { requireLogin: false };
    vi.stubEnv("NODE_ENV", "production");
    const spoofed = { "x-9r-peer-token": "peer-secret", "x-9r-real-ip": "203.0.113.9", host: "localhost" };
    expect(await requireDashboardAdmin(fakeReq(spoofed, "http://localhost/api/x"))).toBe(false);
  });

  it("NODE_ENV=development + Host: localhost without trusted peer headers → false", async () => {
    h.settings = { requireLogin: false };
    vi.stubEnv("NODE_ENV", "development");
    expect(await requireDashboardAdmin(fakeReq({ host: "localhost" }, "http://localhost/api/x"))).toBe(false);
  });

  it("requireLogin:false + trusted loopback peer, no credentials → true", async () => {
    h.settings = { requireLogin: false };
    vi.stubEnv("NODE_ENV", "production");
    expect(await requireDashboardAdmin(fakeReq({ ...LOCAL, host: "localhost" }, "http://localhost/api/x"))).toBe(true);
  });

  it("requireLogin:true + trusted loopback peer without cookie → false", async () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(await requireDashboardAdmin(fakeReq({ ...LOCAL, host: "localhost" }, "http://localhost/api/x"))).toBe(false);
  });
});

describe("POST /api/providers/[providerId]/health (current path until Task 10 move)", () => {
  it("no admin credentials → 403, lease/sweep untouched", async () => {
    const res = await health.POST(req({ Authorization: "Bearer sk-x" }), params("cline"));
    expect(res.status).toBe(403);
    expect(h.acquired).toEqual([]);
    expect(h.sweepArgs).toBeNull();
  });

  it("valid cookie → 200 NDJSON ending with done", async () => {
    const res = await health.POST(req(ADMIN), params("cline"));
    expect(res.status).toBe(200);
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.at(-1)).toMatchObject({ type: "done", result: { status: "applied" } });
    expect(h.sweepArgs).toMatchObject({ providerId: "cline", mode: "manual" });
    expect(h.released).toHaveLength(1);
  });

  it("unknown provider → 404 via isKnownProvider (before lease/sweep)", async () => {
    const res = await health.POST(req(ADMIN), params("definitely-not-a-real-provider-xyz"));
    expect(res.status).toBe(404);
    expect(h.sweepArgs).toBeNull();
  });

  it("cancelled manual run does NOT overwrite global daily history; lease still released", async () => {
    h.sweepImpl = async () => ({ providerId: "cline", storageAlias: "cline", status: "cancelled", ok: [], removed: [], disabled: [], suspects: [], inconclusive: [], untestable: [], combosChanged: [], combosSkipped: [], aliasesRemoved: [] });
    const res = await health.POST(req(ADMIN), params("cline"));
    expect(res.status).toBe(200);
    await res.text();
    expect(h.saveSettingsCalls).toEqual([]);
    expect(h.released).toHaveLength(1);
  });

  it("already-aborted request signal → 499 before lease; sweep (apply) never called", async () => {
    const abortedReq = new Request("http://localhost/api/models/health/cline", {
      method: "POST",
      headers: ADMIN,
      signal: AbortSignal.abort(),
    });
    const res = await health.POST(abortedReq, params("cline"));
    expect(res.status).toBe(499);
    expect(h.acquired).toEqual([]);
    expect(h.sweepArgs).toBeNull();
  });

  it("abort landing during lease acquisition → lease released, sweep (apply) never called", async () => {
    const ac = new AbortController();
    h.onAcquire = () => ac.abort();
    const reqWithSignal = new Request("http://localhost/api/models/health/cline", {
      method: "POST",
      headers: ADMIN,
      signal: ac.signal,
    });
    const res = await health.POST(reqWithSignal, params("cline"));
    expect(res.status).toBe(499);
    expect(h.acquired).toHaveLength(1);
    expect(h.released).toHaveLength(1);
    expect(h.sweepArgs).toBeNull();
  });

  it("lease held → 409 before streaming, sweep never called", async () => {
    h.acquireOk = false;
    const res = await health.POST(req(ADMIN), params("cline"));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "already_running" });
    expect(h.sweepArgs).toBeNull();
  });
});

describe("legacy mutation routes without admin → 403", () => {
  // The import route's first load transforms a large module graph (~4.5s on
  // its own, more under load), which pushed the first test past vitest's
  // default 5s. Pay that once here under a wide hook timeout.
  beforeAll(async () => {
    await import("@/app/api/models/import/[providerId]/route.js");
  }, 60_000);

  it("POST /api/models/import/[providerId] without admin → 403", async () => {
    const { POST } = await import("@/app/api/models/import/[providerId]/route.js");
    const res = await POST(req({}, "http://localhost/api/models/import/cline"), params("cline"));
    expect(res.status).toBe(403);
  });

  it("POST /api/models/custom without admin → 403", async () => {
    const { POST } = await import("@/app/api/models/custom/route.js");
    const res = await POST(new Request("http://localhost/api/models/custom", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerAlias: "x", id: "m1" }),
    }));
    expect(res.status).toBe(403);
  });

  it("POST /api/models/disabled without admin → 403", async () => {
    const { POST } = await import("@/app/api/models/disabled/route.js");
    const res = await POST(new Request("http://localhost/api/models/disabled", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerAlias: "x", ids: ["m1"] }),
    }));
    expect(res.status).toBe(403);
  });

  it("PUT import rule without admin → 403", async () => {
    const { PUT } = await import("@/app/api/models/import/[providerId]/rule/route.js");
    const res = await PUT(new Request("http://localhost/api/models/import/cline/rule", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ filters: {} }),
    }), params("cline"));
    expect(res.status).toBe(403);
  });
});

describe("GET /api/models/health/[providerId] + PUT rule", () => {
  it("GET returns { rule, removed, suspects } for admin; 403 without", async () => {
    h.rules.cline = { enabled: true, updatedAt: "2026-12-16T00:00:00.000Z" };
    h.removed = [{ id: "m9", type: "llm", reason: "discontinued", at: "2026-12-16T00:00:00.000Z" }];
    h.suspectsMap = { m7: { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: "2026-12-16T00:00:00.000Z", source: "sweep" } };
    const okRes = await health.GET(req(ADMIN, "http://localhost/api/models/health/cline", "GET"), params("cline"));
    expect(okRes.status).toBe(200);
    const body = await okRes.json();
    expect(body.rule).toMatchObject({ enabled: true });
    expect(body.removed).toHaveLength(1);
    expect(body.suspects).toEqual([{ id: "m7", type: "llm", verdict: "remove", reasonCode: "model_not_found" }]);
    expect(body.review).toEqual([]);
    const denied = await health.GET(req({}, "http://localhost/api/models/health/cline", "GET"), params("cline"));
    expect(denied.status).toBe(403);
  });

  it("PUT rule validates boolean and requires admin", async () => {
    const put = (headers, body) => healthRule.PUT(new Request("http://localhost/api/models/health/cline/rule", {
      method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    }), params("cline"));
    const ok = await put(ADMIN, { enabled: true });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ rule: { enabled: true } });
    expect(h.saveRuleCalls).toEqual([{ providerId: "cline", enabled: true }]);
    expect((await put(ADMIN, { enabled: "yes" })).status).toBe(400);
    expect((await put({}, { enabled: true })).status).toBe(403);
  });
});

describe("/api/models/health/auto", () => {
  it("GET returns settings + rules; PUT toggles global enabled", async () => {
    h.rules.cline = { enabled: true, updatedAt: "2026-12-16T00:00:00.000Z" };
    const getRes = await healthAuto.GET(req(ADMIN, "http://localhost/api/models/health/auto", "GET"));
    expect(getRes.status).toBe(200);
    const body = await getRes.json();
    expect(body.settings).toMatchObject({ enabled: false });
    expect(body.rules.cline).toMatchObject({ enabled: true });
    const putRes = await healthAuto.PUT(new Request("http://localhost/api/models/health/auto", {
      method: "PUT", headers: { "content-type": "application/json", ...ADMIN }, body: JSON.stringify({ enabled: true }),
    }));
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toMatchObject({ settings: { enabled: true } });
    const denied = await healthAuto.GET(req({}, "http://localhost/api/models/health/auto", "GET"));
    expect(denied.status).toBe(403);
  });

  it("POST run-now sweeps enabled rules daily, persists codes/counts only", async () => {
    h.rules = { cline: { enabled: true }, off: { enabled: false } };
    h.sweepImpl = async () => ({
      providerId: "cline", storageAlias: "cline", status: "applied",
      ok: ["m0"], removed: [{ id: "m1", reasonCode: "model_not_found", status: 404 }],
      disabled: [], suspects: [{ id: "m2", verdict: "disable", reasonCode: "not_in_plan" }],
      inconclusive: [{ id: "m3", reasonCode: "unknown" }], untestable: [],
      combosChanged: [], combosSkipped: [], aliasesRemoved: [],
    });
    const res = await healthAuto.POST(req(ADMIN, "http://localhost/api/models/health/auto"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.providers).toEqual([
      { providerId: "cline", status: "applied", removed: 1, disabled: 0, suspects: ["m2"], review: 0, reviewPending: 0, inconclusive: 1 },
    ]);
    expect(h.sweepArgs).toMatchObject({ providerId: "cline", mode: "daily" });
    expect(h.saveSettingsCalls.at(-1).lastResult.providers).toEqual(body.providers);
    expect(JSON.stringify(h.saveSettingsCalls)).not.toContain("does not exist");
  });

  it("POST while a run is in progress → 409 before sweeping again", async () => {
    h.rules = { cline: { enabled: true } };
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    h.sweepImpl = async () => { await gate; return { status: "applied", removed: [], disabled: [], suspects: [], inconclusive: [] }; };
    const first = healthAuto.POST(req(ADMIN, "http://localhost/api/models/health/auto"));
    const second = await healthAuto.POST(req(ADMIN, "http://localhost/api/models/health/auto"));
    expect(second.status).toBe(409);
    releaseGate();
    const firstRes = await first;
    expect(firstRes.status).toBe(200);
  });
});
