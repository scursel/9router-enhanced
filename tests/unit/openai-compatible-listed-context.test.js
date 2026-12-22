// A custom OpenAI-compatible node's /models listing is the only place its real
// context window is published. vLLM spells it `max_model_len`, OpenRouter-style
// gateways `context_length`. The provider models route used to drop both and
// fill `contextLength` with the name-based guess, which Detect and the import
// picker then stored as a provider-reported fact (a 1M vLLM model stored at
// 128k because its id contains "deepseek").

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { resetCatalogPool } from "../helpers/providerCatalogs.js";

const h = vi.hoisted(() => ({ connection: null }));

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

const { GET } = await import("@/app/api/providers/[id]/models/route.js");

const originalFetch = globalThis.fetch;
const fetchStub = vi.fn();

function listing(models) {
  fetchStub.mockResolvedValue(new Response(JSON.stringify({ object: "list", data: models }), {
    status: 200, headers: { "content-type": "application/json" },
  }));
}

async function getModels() {
  const res = await GET({}, { params: Promise.resolve({ id: "conn-1" }) });
  return (await res.json()).models;
}

beforeEach(() => {
  h.connection = {
    id: "conn-1",
    provider: "openai-compatible-chat-test-node",
    apiKey: "sk-x",
    providerSpecificData: { baseUrl: "http://127.0.0.1:8000/v1/" },
  };
  fetchStub.mockReset();
  globalThis.fetch = fetchStub;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(resetCatalogPool);

describe("openai-compatible /models listing context", () => {
  it("reads vLLM's max_model_len as the provider-reported context", async () => {
    listing([{ id: "DeepSeek-4.1-Flash-1214-BRRR", object: "model", owned_by: "vllm", max_model_len: 1048576 }]);
    const [model] = await getModels();
    expect(model.contextLength).toBe(1048576);
    expect(model.contextLengthEstimated).toBeUndefined();
  });

  it("keeps a listed context_length instead of the name-based guess", async () => {
    listing([{ id: "deepseek-custom", context_length: 200000 }]);
    const [model] = await getModels();
    expect(model.contextLength).toBe(200000);
    expect(model.contextLengthEstimated).toBeUndefined();
  });

  it("a built-in config-driven provider (openrouter) keeps its listed context_length too", async () => {
    h.connection = { id: "conn-1", provider: "openrouter", apiKey: "sk-or-x", providerSpecificData: {} };
    listing([{ id: "deepseek/deepseek-custom", context_length: 163840 }]);
    const [model] = await getModels();
    expect(model.contextLength).toBe(163840);
    expect(model.contextLengthEstimated).toBeUndefined();
  });

  it("still fills an estimate when nothing is listed, and marks it as one", async () => {
    listing([{ id: "deepseek-custom" }]);
    const [model] = await getModels();
    expect(model.contextLength).toBeGreaterThan(0);
    expect(model.contextLengthEstimated).toBe(true);
  });
});
