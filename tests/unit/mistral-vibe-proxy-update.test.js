import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let PUT;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-vibe-proxy-put-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  ({ PUT } = await import("@/app/api/providers/[id]/route.js"));
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

beforeEach(async () => {
  vi.stubGlobal("fetch", () => { throw new Error("vibe proxy update must not call upstream"); });
  for (const connection of await db.getProviderConnections()) await db.deleteProviderConnection(connection.id);
});

const params = (id) => ({ params: Promise.resolve({ id }) });
const req = (body) => ({ json: async () => body });

function seedLegacy(extra = {}) {
  return db.createProviderConnection({
    provider: "mistral-vibe",
    authType: "apikey",
    name: "legacy",
    apiKey: "fixture-key",
    providerSpecificData: {
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:9",
      ...extra,
    },
  });
}

describe("PUT /api/providers/[id] mistral-vibe proxy recovery", () => {
  it("rejects a rename that would keep a legacy proxy and says how to clear it", async () => {
    const conn = await seedLegacy();
    const res = await PUT(req({ name: "renamed" }), params(conn.id));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("Vibe ACP cannot enforce this proxy configuration");
    expect(body.error).toContain("connectionProxyEnabled");
    expect(body.error).toContain("proxyPoolId");
    expect((await db.getProviderConnectionById(conn.id)).name).toBe("legacy");
  });

  it("accepts an update that clears the legacy proxy", async () => {
    const conn = await seedLegacy();
    const res = await PUT(req({ connectionProxyEnabled: false }), params(conn.id));
    expect(res.status).toBe(200);
    const saved = await db.getProviderConnectionById(conn.id);
    expect(saved.providerSpecificData.connectionProxyEnabled).toBe(false);
  });

  it("still rejects a clear that leaves a proxy pool on the resulting config", async () => {
    const conn = await seedLegacy({ proxyPoolId: "pool-1" });
    const res = await PUT(req({ connectionProxyEnabled: false }), params(conn.id));
    expect(res.status).toBe(400);
    expect((await db.getProviderConnectionById(conn.id)).providerSpecificData.proxyPoolId).toBe("pool-1");
  });
});
