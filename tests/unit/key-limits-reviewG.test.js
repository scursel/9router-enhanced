// key-limits reviewG (defensive re-check of the keys integration):
//  1. the canonical client-key extractor (src/shared/utils/clientKey.js, shared by
//     the dashboard guard, the per-key gate and the usage rows) reads Bearer,
//     x-api-key, x-goog-api-key, ?key=. A key sent as x-goog-api-key/?key= must
//     not be recorded with apiKey=null (its spend would never count toward its
//     per-key limit). The handlers' own extractApiKey (sse/services/auth.js)
//     stays the NARROW native rule (Bearer / x-api-key only) for requireApiKey;
//     it must NOT read the Google-style transports, or authentication would
//     widen — this suite pins both sides.
//  2. POST /api/keys must enforce the same name contract as PUT (trim,
//     required string, <=100) and accept an optional validated note.
//  3. Repo createApiKey persists note supplied at creation.
// Offline only: handler deps mocked; repo part uses a temp DATA_DIR.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
  getProviderConnections: vi.fn(async () => []),
  validateApiKey: vi.fn(async () => false),
  updateProviderConnection: vi.fn(async () => {}),
  getSettings: vi.fn(async () => ({})),
  getProxyPools: vi.fn(async () => []),
  getApiKeys: vi.fn(async () => []),
  createApiKey: vi.fn(),
}));
vi.mock("@/lib/localDb", () => localDb);
vi.mock("@/dashboardGuard", () => ({ requireDashboardApiAccess: async () => null }));

const dbIndex = vi.hoisted(() => ({ getApiKeyPeriodUsage: vi.fn(async () => ({ cost: 0, tokens: 0 })) }));
vi.mock("@/lib/db/index.js", () => dbIndex);

vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "machine-test" }));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: async () => ({}),
  pickProxyPoolId: () => null,
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => null,
  getAntigravityModelQuota: async () => null,
  handleAntigravityQuotaError: async () => null,
  clearAntigravityStrikes: vi.fn(),
}));
vi.mock("@/sse/services/codexQuotaRecovery.js", () => ({ recoverCodexRateLimitLocks: async () => {} }));
vi.mock("@/sse/services/claudeQuotaRecovery.js", () => ({ recoverClaudeRateLimitLocks: async () => {} }));
vi.mock("@/lib/localBalanceGuard.js", () => ({
  preloadLocalBalanceGuard: async () => {},
  isConnectionLocalBalanceExhaustedSync: () => false,
}));

const { extractApiKey } = await import("@/sse/services/auth.js");
const { extractClientKey } = await import("@/shared/utils/clientKey.js");
const { POST } = await import("@/app/api/keys/route.js");

const req = (url, headers = {}) => new Request(url, { headers });

describe("reviewG: canonical extractClientKey reads the guard/gate transports", () => {
  it("Bearer wins over every other transport", () => {
    const r = req("http://localhost/v1/chat/completions?key=query-key", {
      Authorization: "Bearer bearer-key",
      "x-api-key": "x-key",
      "x-goog-api-key": "goog-key",
    });
    expect(extractClientKey(r)).toBe("bearer-key");
  });

  it("x-api-key is second", () => {
    const r = req("http://localhost/v1/messages?key=query-key", {
      "x-api-key": "x-key",
      "x-goog-api-key": "goog-key",
    });
    expect(extractClientKey(r)).toBe("x-key");
  });

  it("x-goog-api-key is recognised (was invisible: usage unattributed)", () => {
    const r = req("http://localhost/v1/chat/completions", { "x-goog-api-key": "goog-key" });
    expect(extractClientKey(r)).toBe("goog-key");
  });

  it("?key= is recognised when no header is present", () => {
    const r = req("http://localhost/v1/chat/completions?key=query-key");
    expect(extractClientKey(r)).toBe("query-key");
  });

  it("x-goog-api-key beats ?key=", () => {
    const r = req("http://localhost/v1/chat/completions?key=query-key", { "x-goog-api-key": "goog-key" });
    expect(extractClientKey(r)).toBe("goog-key");
  });

  it("returns null when no key is presented anywhere", () => {
    expect(extractClientKey(req("http://localhost/v1/models"))).toBe(null);
  });
});

describe("reviewG: native extractApiKey stays narrow (auth is not widened)", () => {
  it("Bearer and x-api-key still authenticate", () => {
    expect(extractApiKey(req("http://localhost/v1/chat/completions", { Authorization: "Bearer bearer-key" }))).toBe("bearer-key");
    expect(extractApiKey(req("http://localhost/v1/messages", { "x-api-key": "x-key" }))).toBe("x-key");
  });

  it("x-goog-api-key / ?key= alone do not widen requireApiKey authentication", () => {
    expect(extractApiKey(req("http://localhost/v1/chat/completions", { "x-goog-api-key": "goog-key" }))).toBe(null);
    expect(extractApiKey(req("http://localhost/v1/chat/completions?key=query-key"))).toBe(null);
    expect(extractApiKey(req("http://localhost/v1/chat/completions?key=query-key", { "x-goog-api-key": "goog-key" }))).toBe(null);
  });

  it("returns null when no Bearer/x-api-key is presented", () => {
    expect(extractApiKey(req("http://localhost/v1/models"))).toBe(null);
  });
});

describe("reviewG: POST /api/keys name/note contract (parity with PUT)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localDb.createApiKey.mockResolvedValue({ id: "k1", key: "sk-test", name: "n", isActive: true, limit: null, expiresAt: null });
  });
  afterEach(() => vi.clearAllMocks());

  async function post(body) {
    const res = await POST(new Request("http://localhost/api/keys", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json() };
  }

  it("rejects a whitespace-only name with 400 and never creates", async () => {
    const r = await post({ name: "   " });
    expect(r.status).toBe(400);
    expect(localDb.createApiKey).not.toHaveBeenCalled();
  });

  it("rejects a non-string name with 400", async () => {
    const r = await post({ name: 123 });
    expect(r.status).toBe(400);
    expect(localDb.createApiKey).not.toHaveBeenCalled();
  });

  it("rejects an over-long name (>100) with 400", async () => {
    const r = await post({ name: "x".repeat(101) });
    expect(r.status).toBe(400);
    expect(localDb.createApiKey).not.toHaveBeenCalled();
  });

  it("trims the name before creating (legacy callers unchanged)", async () => {
    const r = await post({ name: "  plain  " });
    expect(r.status).toBe(201);
    expect(localDb.createApiKey).toHaveBeenCalledWith("plain", "machine-test", {});
  });

  it("accepts a note at creation, trimmed, and forwards it", async () => {
    const r = await post({ name: "ci", note: "  hello  " });
    expect(r.status).toBe(201);
    expect(localDb.createApiKey).toHaveBeenCalledWith("ci", "machine-test", { note: "hello" });
  });

  it("empty note at creation forwards null (same as PUT clear)", async () => {
    const r = await post({ name: "ci", note: "" });
    expect(r.status).toBe(201);
    expect(localDb.createApiKey).toHaveBeenCalledWith("ci", "machine-test", { note: null });
  });

  it("rejects a non-string / over-long note with 400 and never creates", async () => {
    expect((await post({ name: "ci", note: 42 })).status).toBe(400);
    expect((await post({ name: "ci", note: "y".repeat(501) })).status).toBe(400);
    expect(localDb.createApiKey).not.toHaveBeenCalled();
  });
});

describe("reviewG: repo persists note supplied at creation", () => {
  let tempDir;
  const originalDataDir = process.env.DATA_DIR;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-key-reviewg-"));
    process.env.DATA_DIR = tempDir;
  });

  afterEach(() => {
    try { global._dbAdapter?.instance?.close?.(); } catch {}
    delete global._dbAdapter;
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  it("createApiKey(name, machineId, { note }) round-trips; absent note stays null", async () => {
    vi.resetModules();
    const repo = await import("@/lib/db/repos/apiKeysRepo.js");
    const noted = await repo.createApiKey("noted", "m1", { note: "hello" });
    expect(noted.note).toBe("hello");
    expect((await repo.getApiKeyByKey(noted.key)).note).toBe("hello");

    const plain = await repo.createApiKey("plain", "m1");
    expect(plain.note).toBe(null);
    expect((await repo.getApiKeyByKey(plain.key)).note).toBe(null);
  });
});
