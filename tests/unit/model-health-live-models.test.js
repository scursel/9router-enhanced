// Task 7 — live model discovery: SSRF-hardened fetches for
// connection-configured URLs, allowlisted warningCode instead of free-text
// warnings, and no raw upstream bodies in logs or responses.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { resetCatalogPool } from "../helpers/providerCatalogs.js";

const h = vi.hoisted(() => ({
  connection: null,
  connections: [],
}));

vi.mock("@/lib/db/repos/connectionsRepo.js", async (importOriginal) => ({
  ...(await importOriginal()),
  ...(await import("../helpers/providerCatalogs.js")).catalogRepo(() => [h.connection]),
}));
vi.mock("@/models", () => ({
  getProviderConnectionById: async (id) => (h.connection && h.connection.id === id ? h.connection : null),
}));
vi.mock("@/sse/services/tokenRefresh", () => ({
  refreshGoogleToken: async () => null,
  refreshCodexToken: async () => null,
  updateProviderCredentials: async () => {},
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: async () => ({
    connectionProxyEnabled: false, connectionProxyUrl: "", connectionNoProxy: "",
    proxyPoolId: null, vercelRelayUrl: "", strictProxy: false,
  }),
}));
vi.mock("@/lib/db/index.js", () => ({
  getProviderConnections: async () => h.connections,
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
}));
vi.mock("@/lib/modelImport/internal.js", () => ({
  internalBaseUrl: () => "http://internal.test",
  getInternalHeaders: async () => ({}),
}));

const { GET } = await import("@/app/api/providers/[id]/models/route.js");
const { fetchLiveModels, MAX_CONNECTION_ATTEMPTS } = await import("@/lib/modelImport/candidates.js");

const originalFetch = globalThis.fetch;
const fetchStub = vi.fn();

const ollamaConn = () => ({
  id: "conn-1",
  provider: "ollama-local",
  providerSpecificData: { baseUrl: "http://127.0.0.1:1234" },
});

async function getModels(id = "conn-1") {
  const res = await GET({}, { params: Promise.resolve({ id }) });
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  h.connection = ollamaConn();
  h.connections = [];
  fetchStub.mockReset();
  globalThis.fetch = fetchStub;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

beforeEach(resetCatalogPool);

describe("connection-configured discovery URL (ollama-local)", () => {
  it("configured http://127.0.0.1:1234 endpoint is still fetched (trusted origin)", async () => {
    fetchStub.mockResolvedValue(new Response(JSON.stringify({ models: [{ name: "llama3" }] }), {
      status: 200, headers: { "content-type": "application/json" },
    }));
    const { status, body } = await getModels();
    expect(status).toBe(200);
    expect(body.models).toHaveLength(1);
    expect(String(fetchStub.mock.calls[0][0])).toContain("127.0.0.1:1234");
  });

  it("a redirect to http://169.254.169.254/ is refused (no second fetch, warningCode)", async () => {
    fetchStub.mockResolvedValue(new Response("", {
      status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" },
    }));
    const { body } = await getModels();
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(body.warningCode).toBe("discovery_blocked_url");
    expect(JSON.stringify(body)).not.toContain("169.254.169.254");
  });

  it("failing upstream body sentinel never reaches console.* or the JSON response", async () => {
    const SENTINEL = "SENTINEL_SECRET_123";
    const spies = ["log", "warn", "error", "info", "debug"].map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}));
    fetchStub.mockResolvedValue(new Response(`upstream exploded ${SENTINEL}`, { status: 500 }));
    const { body } = await getModels();
    expect(body.warningCode).toBe("discovery_http_error");
    expect(JSON.stringify(body)).not.toContain(SENTINEL);
    for (const spy of spies) {
      const printed = spy.mock.calls.map((c) => c.map(String).join(" ")).join(" | ");
      expect(printed).not.toContain(SENTINEL);
    }
  });
});

describe("fetchLiveModels (candidates extraction)", () => {
  it("tries up to MAX_CONNECTION_ATTEMPTS connections before giving up", async () => {
    h.connections = Array.from({ length: 6 }, (_, i) => ({ id: `c${i}`, isActive: true }));
    const fetchImpl = vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ models: [], warningCode: "discovery_http_error" }),
    }));
    const out = await fetchLiveModels("openrouter", { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(MAX_CONNECTION_ATTEMPTS);
    expect(out.models).toEqual([]);
    expect(out.source).toBe("connection");
    expect(out.warningCode).toBe("discovery_http_error");
  });

  it("stops at the first connection that returns models", async () => {
    h.connections = [
      { id: "c0", isActive: true },
      { id: "c1", isActive: true },
      { id: "c2", isActive: true },
    ];
    const fetchImpl = vi.fn(async (url) => ({
      ok: true, status: 200,
      json: async () => String(url).includes("c0")
        ? { models: [] }
        : { models: [{ id: "model-a" }] },
    }));
    const out = await fetchLiveModels("openrouter", { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(out.connectionId).toBe("c1");
    expect(out.models).toEqual([{ id: "model-a" }]);
    expect(out.warningCode).toBeUndefined();
  });
});
