// Audit BLOCKER 1 — generic PATCH /api/settings and POST
// /api/combos/remove-model must require a dashboard admin session, and the
// generic PATCH must not write autoModelImportRules (owned by the validated
// import-rule route, like autoModelHealth*).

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

const h = vi.hoisted(() => ({
  settings: { requireLogin: true },
  updates: [],
}));

vi.mock("@/lib/auth/dashboardSession.js", () => ({
  verifyDashboardAuthToken: async (token) => token === "valid-admin-token",
  getDashboardAuthSession: async (token) => (token === "valid-admin-token" ? { role: "admin" } : null),
  isPasswordSession: () => false,
  setDashboardAuthCookie: vi.fn(),
}));
vi.mock("@/lib/db/index.js", () => ({
  getSettings: async () => ({ ...h.settings }),
  updateSettings: async (patch) => { h.updates.push(patch); return { ...h.settings, ...patch }; },
  clearRemovedModels: vi.fn(async () => []),
}));
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ ...h.settings }),
  updateSettings: async (patch) => { h.updates.push(patch); return { ...h.settings, ...patch }; },
  removeModelFromCombos: vi.fn(async (candidates) => candidates.map((name) => ({ name, remainingCount: 0 }))),
}));
vi.mock("@/lib/network/outboundProxy", () => ({ applyOutboundProxyEnv: vi.fn() }));
vi.mock("open-sse/services/combo.js", () => ({ resetComboRotation: vi.fn() }));

const { PATCH } = await import("@/app/api/settings/route.js");
const { POST: removeModelPOST } = await import("@/app/api/combos/remove-model/route.js");

function patchReq(body, { admin = false } = {}) {
  const req = new Request("http://localhost:20128/api/settings", {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      ...(admin ? { cookie: "auth_token=valid-admin-token" } : {}),
    },
    body: JSON.stringify(body),
  });
  req.cookies = {
    get: (name) => (admin && name === "auth_token" ? { value: "valid-admin-token" } : undefined),
  };
  return req;
}

beforeEach(() => {
  h.settings = { requireLogin: true };
  h.updates = [];
});

describe("PATCH /api/settings admin gate", () => {
  it("rejects a non-admin caller (403) without writing", async () => {
    const res = await PATCH(patchReq({ outboundProxyEnabled: true }));
    expect(res.status).toBe(403);
    expect(h.updates).toEqual([]);
  });

  it("allows a dashboard admin and strips autoModelImportRules + autoModelHealth*", async () => {
    const res = await PATCH(patchReq({
      outboundProxyEnabled: false,
      autoModelImportRules: { evil: { filters: {}, testFirst: false } },
      autoModelHealth: { enabled: true },
      autoModelHealthRules: { evil: { enabled: true } },
    }, { admin: true }));
    expect(res.status).toBe(200);
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]).not.toHaveProperty("autoModelImportRules");
    expect(h.updates[0]).not.toHaveProperty("autoModelHealth");
    expect(h.updates[0]).not.toHaveProperty("autoModelHealthRules");
    expect(h.updates[0].outboundProxyEnabled).toBe(false);
  });
});

describe("POST /api/combos/remove-model admin gate", () => {
  it("rejects a non-admin caller (403)", async () => {
    const res = await removeModelPOST(new Request("http://x/api/combos/remove-model", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ candidates: ["or/gpt-5"] }),
    }));
    expect(res.status).toBe(403);
  });
});
