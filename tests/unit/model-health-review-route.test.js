// Review decision route: POST /api/models/health/[providerId]/review.
// Admin-gated like every catalog mutation; validates the body, delegates
// to decideReviewEntry (same lease + apply path as a sweep), maps codes.

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  settings: { requireLogin: true },
  calls: [],
  allCalls: [],
  allResult: { status: "ok", results: [] },
  result: { status: "ok", removed: [], disabled: [], combosChanged: [], combosSkipped: [], aliasesRemoved: [], revalidationDropped: [] },
}));

vi.mock("@/lib/auth/dashboardSession.js", () => ({
  verifyDashboardAuthToken: async (token) => token === "valid-admin-token",
}));
vi.mock("@/lib/db/index.js", () => ({
  getSettings: async () => ({ ...h.settings }),
}));
vi.mock("@/lib/modelHealth/review.js", () => ({
  decideReviewEntry: async (args) => {
    h.calls.push(args);
    return h.result;
  },
  decideAllReviewEntries: async (args) => {
    h.allCalls.push(args);
    return h.allResult;
  },
}));

const { POST } = await import("@/app/api/models/health/[providerId]/review/route.js");

const ADMIN_COOKIE = { cookie: "auth_token=valid-admin-token" };
const AT = "2026-12-16T10:00:00.000Z";
const post = (body, headers = ADMIN_COOKIE, providerId = "cline") => POST(new Request(`http://localhost/api/models/health/${providerId}/review`, {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
}), { params: Promise.resolve({ providerId }) });

beforeEach(() => {
  h.calls = [];
  h.allCalls = [];
  h.allResult = { status: "ok", results: [] };
  h.result = { status: "ok", removed: [], disabled: [], combosChanged: [], combosSkipped: [], aliasesRemoved: [], revalidationDropped: [] };
});

describe("POST review route", () => {
  it("non-admin caller → 403, decision never runs", async () => {
    const res = await post({ modelId: "m1", type: "llm", at: AT, action: "remove" }, {});
    expect(res.status).toBe(403);
    expect(h.calls).toEqual([]);
  });

  it("invalid body (missing modelId / bad action) → 400", async () => {
    expect((await post({ action: "remove" })).status).toBe(400);
    expect((await post({ modelId: "m1", action: "explode" })).status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  it("admin + valid body → 200 with the apply summary; exact type is required (no default)", async () => {
    h.result = { status: "ok", removed: ["m1"], disabled: [], combosChanged: [], combosSkipped: [], aliasesRemoved: [], revalidationDropped: [] };
    const res = await post({ modelId: "m1", type: "llm", at: AT, action: "remove" });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe("ok");
    expect(data.removed).toEqual(["m1"]);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ providerId: "cline", modelId: "m1", type: "llm", at: AT, action: "remove" });
  });

  it("not_found → 404, busy → 409, cancelled → 499", async () => {
    h.result = { status: "not_found" };
    expect((await post({ modelId: "m1", type: "llm", at: AT, action: "dismiss" })).status).toBe(404);
    h.result = { status: "busy" };
    expect((await post({ modelId: "m1", type: "llm", at: AT, action: "dismiss" })).status).toBe(409);
    h.result = { status: "cancelled" };
    expect((await post({ modelId: "m1", type: "llm", at: AT, action: "dismiss" })).status).toBe(499);
  });

  it("missing or empty type → 400, decision never runs (no llm default)", async () => {
    expect((await post({ modelId: "m1", action: "remove" })).status).toBe(400);
    expect((await post({ modelId: "m1", type: "", action: "remove" })).status).toBe(400);
    expect((await post({ modelId: "m1", type: 42, action: "remove" })).status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  it("alias providerId (cx for codex) → 400, decision never runs under a foreign lease", async () => {
    const res = await post({ modelId: "m1", type: "llm", at: AT, action: "remove" }, ADMIN_COOKIE, "cx");
    expect(res.status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  it("model changed since the test → 409 model_changed; type conflict → 409 type_conflict", async () => {
    h.result = { status: "changed" };
    let res = await post({ modelId: "m1", type: "llm", at: AT, action: "remove" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("model_changed");
    h.result = { status: "conflict" };
    res = await post({ modelId: "m1", type: "llm", at: AT, action: "disable" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("type_conflict");
  });

  it("apply_all is admin-gated like single decisions", async () => {
    const res = await post({ action: "apply_all" }, {});
    expect(res.status).toBe(403);
    expect(h.allCalls).toEqual([]);
  });

  it("apply_all returns per-entry ids/types/actions/status codes only", async () => {
    h.allResult = { status: "ok", results: [{ id: "m1", type: "llm", action: "remove", status: "ok" }, { id: "m2", type: "llm", action: "disable", status: "conflict" }] };
    const shown = [{ id: "m1", type: "llm", at: AT }, { id: "m2", type: "llm", at: AT }];
    const res = await post({ action: "apply_all", entries: shown });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", results: h.allResult.results });
    // The selection on screen is forwarded as-is (never "everything pending").
    expect(h.allCalls[0]).toMatchObject({ providerId: "cline", entries: shown });
  });

  it("missing at → 400, decision never runs", async () => {
    expect((await post({ modelId: "m1", type: "llm", action: "remove" })).status).toBe(400);
    expect((await post({ modelId: "m1", type: "llm", at: "", action: "remove" })).status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  it("live list unavailable → 503 catalog_unavailable", async () => {
    h.result = { status: "unverifiable" };
    const res = await post({ modelId: "m1", type: "llm", at: AT, action: "disable" });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("catalog_unavailable");
  });

  it("apply_all with an alias providerId → 400, never runs", async () => {
    const res = await post({ action: "apply_all" }, ADMIN_COOKIE, "cx");
    expect(res.status).toBe(400);
    expect(h.allCalls).toEqual([]);
  });
});
