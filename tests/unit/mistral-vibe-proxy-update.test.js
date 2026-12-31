import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let PUT;
let testSingleConnection;
let cliToken;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-vibe-proxy-put-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  const { getConsistentMachineId } = await import("@/shared/utils/machineId");
  cliToken = await getConsistentMachineId("9r-cli-auth");
  ({ PUT } = await import("@/app/api/providers/[id]/route.js"));
  ({ testSingleConnection } = await import("@/app/api/providers/[id]/test/testUtils.js"));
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
const req = (body) => new Request("http://127.0.0.1:20128/api/providers/test", {
  method: "PUT",
  headers: { "Content-Type": "application/json", "x-9r-cli-token": cliToken },
  body: JSON.stringify(body),
});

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

  it("persists root-level strict-proxy clearing, so the next rename passes", async () => {
    const conn = await seedLegacy({ strictProxy: true, vercelRelayUrl: "https://relay.example", connectionProxyPoolId: "pool-9" });
    const clear = await PUT(req({ connectionProxyEnabled: false, strictProxy: false, vercelRelayUrl: null, connectionProxyPoolId: "" }), params(conn.id));
    expect(clear.status).toBe(200);
    const saved = await db.getProviderConnectionById(conn.id);
    expect(saved.providerSpecificData.strictProxy).toBeUndefined();
    expect(saved.providerSpecificData.vercelRelayUrl).toBeUndefined();
    expect(saved.providerSpecificData.connectionProxyPoolId).toBeUndefined();
    // The recovery must stick: a plain rename afterwards must not bounce with 400.
    const rename = await PUT(req({ name: "renamed" }), params(conn.id));
    expect(rename.status).toBe(200);
    expect((await db.getProviderConnectionById(conn.id)).name).toBe("renamed");
  });

  it("does not persist root-level strict-proxy fields for non-vibe providers (audit finding)", async () => {
    const conn = await db.createProviderConnection({
      provider: "mistral",
      authType: "apikey",
      name: "other",
      apiKey: "fixture-key",
      providerSpecificData: {},
    });
    const res = await PUT(req({ strictProxy: true, vercelRelayUrl: "https://relay.example", connectionProxyPoolId: "pool-x" }), params(conn.id));
    expect(res.status).toBe(200);
    const saved = await db.getProviderConnectionById(conn.id);
    // An empty psd may come back undefined; the point is the fields are nowhere.
    expect(saved.providerSpecificData?.strictProxy).toBeUndefined();
    expect(saved.providerSpecificData?.vercelRelayUrl).toBeUndefined();
    expect(saved.providerSpecificData?.connectionProxyPoolId).toBeUndefined();
  });
});

describe("POST /api/providers/[id]/test mistral-vibe proxy guard", () => {
  it("returns invalid with the proxy message and does not call whoami", async () => {
    const conn = await seedLegacy();
    const result = await testSingleConnection(conn.id);
    expect(result.valid).toBe(false);
    expect(result.error).toBe("Vibe ACP cannot enforce this proxy configuration");
    const saved = await db.getProviderConnectionById(conn.id);
    expect(saved.testStatus).toBe("error");
    expect(saved.lastError).toBe(result.error);
  });

  it("rejects a proxy pool before resolving it", async () => {
    const conn = await seedLegacy({ connectionProxyEnabled: false, proxyPoolId: "missing-pool" });
    const result = await testSingleConnection(conn.id);
    expect(result.valid).toBe(false);
    expect(result.error).toBe("Vibe ACP cannot enforce this proxy configuration");
  });

  it("checks the plan key directly when no proxy is stored", async () => {
    const conn = await db.createProviderConnection({
      provider: "mistral-vibe",
      authType: "apikey",
      name: "clean",
      apiKey: "fixture-key",
      providerSpecificData: {},
    });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ plan_type: "CHAT" }), { status: 200 }));
    const result = await testSingleConnection(conn.id);
    expect(result.valid).toBe(true);
    expect(result.error).toBeNull();
  });
});
