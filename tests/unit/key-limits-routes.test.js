// key-limits routes (77dc9233 nome/nota + 8c6fb55a limites/expiração):
// POST /api/keys valida limit/expiresAt; PUT /api/keys/[id] valida
// name/note/limit/expiresAt antes de tocar o repositório. Mocks offline.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  getApiKeys: vi.fn(),
  createApiKey: vi.fn(),
  getApiKeyById: vi.fn(),
  updateApiKey: vi.fn(),
  deleteApiKey: vi.fn(),
}));
vi.mock("@/lib/localDb", () => localDb);
vi.mock("@/dashboardGuard", () => ({ requireDashboardApiAccess: async () => null }));

const dbIndex = vi.hoisted(() => ({ getApiKeyPeriodUsage: vi.fn(async () => ({ cost: 0, tokens: 0 })) }));
vi.mock("@/lib/db/index.js", () => dbIndex);

vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "machine-test" }));

const { POST } = await import("@/app/api/keys/route.js");
const { PUT } = await import("@/app/api/keys/[id]/route.js");

beforeEach(() => {
  vi.clearAllMocks();
  dbIndex.getApiKeyPeriodUsage.mockResolvedValue({ cost: 0, tokens: 0 });
  localDb.createApiKey.mockResolvedValue({ id: "k1", key: "sk-test", name: "n", isActive: true, limit: null, expiresAt: null });
  localDb.getApiKeyById.mockResolvedValue({ id: "k1", name: "old", isActive: true });
  localDb.updateApiKey.mockImplementation(async (id, data) => ({ id, name: "old", isActive: true, ...data }));
});

afterEach(() => vi.clearAllMocks());

async function post(body) {
  const res = await POST(new Request("http://localhost/api/keys", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
}

async function put(id, body) {
  const res = await PUT(
    new Request(`http://localhost/api/keys/${id}`, { method: "PUT", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );
  return { status: res.status, body: await res.json() };
}

describe("POST /api/keys — limit validation", () => {
  it("rejects a malformed limit with 400 and never creates the key", async () => {
    const r = await post({ name: "ci", limit: { type: "usd", value: -5, reset: "never" } });
    expect(r.status).toBe(400);
    expect(localDb.createApiKey).not.toHaveBeenCalled();
  });

  it("rejects an invalid expiresAt with 400", async () => {
    const r = await post({ name: "ci", expiresAt: "whenever" });
    expect(r.status).toBe(400);
    expect(localDb.createApiKey).not.toHaveBeenCalled();
  });

  it("forwards a valid limit + expiry to createApiKey", async () => {
    const r = await post({
      name: "ci",
      limit: { type: "tokens", value: 1000, reset: "daily" },
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
    expect(r.status).toBe(201);
    expect(localDb.createApiKey).toHaveBeenCalledWith("ci", "machine-test", {
      limit: { type: "tokens", value: 1000, reset: "daily" },
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
  });

  it("creates without limits exactly as before (legacy callers)", async () => {
    const r = await post({ name: "plain" });
    expect(r.status).toBe(201);
    expect(localDb.createApiKey).toHaveBeenCalledWith("plain", "machine-test", {});
  });
});

describe("PUT /api/keys/[id] — name/note/limit validation", () => {
  it("rejects an empty name with 400", async () => {
    const r = await put("k1", { name: "   " });
    expect(r.status).toBe(400);
    expect(localDb.updateApiKey).not.toHaveBeenCalled();
  });

  it("rejects an over-long name and an over-long note with 400", async () => {
    expect((await put("k1", { name: "x".repeat(101) })).status).toBe(400);
    expect((await put("k1", { note: "y".repeat(501) })).status).toBe(400);
    expect(localDb.updateApiKey).not.toHaveBeenCalled();
  });

  it("rejects a malformed limit with 400", async () => {
    const r = await put("k1", { limit: { type: "tokens", value: 1.5, reset: "never" } });
    expect(r.status).toBe(400);
    expect(localDb.updateApiKey).not.toHaveBeenCalled();
  });

  it("trims and forwards name + note + limit + expiry", async () => {
    const r = await put("k1", {
      name: "  renamed  ",
      note: "  hello  ",
      limit: { type: "usd", value: 3, reset: "monthly" },
      expiresAt: null,
    });
    expect(r.status).toBe(200);
    expect(localDb.updateApiKey).toHaveBeenCalledWith("k1", {
      name: "renamed",
      note: "hello",
      limit: { type: "usd", value: 3, reset: "monthly" },
      expiresAt: null,
    });
  });

  it("clears the note with an empty string (null stored)", async () => {
    const r = await put("k1", { note: "" });
    expect(r.status).toBe(200);
    expect(localDb.updateApiKey.mock.calls[0][1].note).toBe(null);
  });

  it("pause/resume-only body still works (no limit fields touched)", async () => {
    const r = await put("k1", { isActive: false });
    expect(r.status).toBe(200);
    const data = localDb.updateApiKey.mock.calls[0][1];
    expect(data.isActive).toBe(false);
    expect("limit" in data).toBe(false);
    expect("expiresAt" in data).toBe(false);
  });
});
