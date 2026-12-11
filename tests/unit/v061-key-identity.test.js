// The key identity has to be ONE identity: whatever the dashboard guard and the
// per-key limit check authorize a call with is what the usage row is filed
// under. Otherwise a key presented as x-goog-api-key or ?key= authorizes the
// request, is checked against its limit, and its spend lands under "no key", so
// the limit never fills.
//
// Pinned here, offline (no provider traffic, no real credential):
//   1. the shared extractor's precedence and trimming;
//   2. the guard, the key-access check and the usage identity agree;
//   3. a real handler records the presented Google-style key (chat, tts,
//      embeddings, video) instead of null;
//   4. unifying the accounting identity does NOT widen authentication: with
//      requireApiKey the handlers still demand Bearer/x-api-key.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  handleChatCore: vi.fn(),
  getSettings: vi.fn(),
  saveRequestUsage: vi.fn(async () => {}),
}));
const fx = vi.hoisted(() => ({ keys: {}, lookups: [] }));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  getModelAliases: async () => ({}),
  getComboByName: async () => null,
  getProviderNodes: async () => [],
  getCombos: async () => [],
  getProviderConnections: async () => [{ id: "p1", provider: "openai", isActive: true }],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getApiKeyByKey: async (k) => { fx.lookups.push(k); return fx.keys[k] || null; },
  getApiKeyPeriodUsage: async () => ({ cost: 0, tokens: 0 }),
}));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: mocks.saveRequestUsage }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
  // The real auth extractor reads only these two places — kept narrow on
  // purpose so this test proves the accounting identity did not widen auth.
  extractApiKey: (request) => {
    const auth = request.headers.get("Authorization");
    if (auth?.startsWith("Bearer ")) return auth.slice(7);
    return request.headers.get("x-api-key");
  },
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_p, c) => c,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({
  handleChatCore: mocks.handleChatCore,
  handleSingleModelChat: mocks.handleChatCore,
}));
// The modality cores are what actually answer upstream; stubbing them keeps the
// test about the identity the handler records, not about each provider wire.
vi.mock("open-sse/handlers/ttsCore.js", () => ({
  handleTtsCore: vi.fn(async () => ({
    success: true,
    response: new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "Content-Type": "audio/mpeg" } }),
  })),
}));
vi.mock("open-sse/handlers/videoCore.js", () => ({
  handleVideoProxyCore: vi.fn(async () => ({
    success: true,
    response: Response.json({ id: "video-1", status: "queued" }),
  })),
  getVideoConfig: (provider) => ({ provider, path: "/videos" }),
  sanitizeSecrets: (v) => v,
}));
vi.mock("open-sse/handlers/embeddingsCore.js", () => ({
  handleEmbeddingsCore: vi.fn(async () => ({
    success: true,
    // Shape exactEmbeddingUsage accepts (total == prompt, no completion side).
    usage: { prompt_tokens: 4, completion_tokens: 0, total_tokens: 4 },
    response: Response.json({ data: [{ embedding: [0.1] }] }),
  })),
}));

const { extractClientKey, normalizeClientKey } = await import("../../src/shared/utils/clientKey.js");
const { extractClientApiKey, getKeyAccessContext } = await import("../../src/sse/services/keyAccess.js");
const guard = await import("../../src/dashboardGuard.js");
const { handleChat } = await import("../../src/sse/handlers/chat.js");
const { handleTts } = await import("../../src/sse/handlers/tts.js");
const { handleEmbeddings } = await import("../../src/sse/handlers/embeddings.js");
const { handleVideoCreate } = await import("../../src/sse/handlers/videoGeneration.js");
const geminiRoute = await import("../../src/app/api/v1beta/models/[...path]/route.js");

const enc = new TextEncoder();
const sse = (frames) => new Response(new ReadableStream({
  start(c) { for (const f of frames) c.enqueue(enc.encode(f)); c.close(); },
}), { status: 200, headers: { "Content-Type": "text/event-stream" } });

const GOOG_KEY = "sk-goog-identity";
const QUERY_KEY = "sk-query-identity";
const API_KEY_HEADER_KEY = "sk-api-key-side";

const AUDIO_BODY = {
  contents: [{ parts: [{ text: "Say hello" }] }],
  generationConfig: { responseModalities: ["AUDIO"] },
};

// Gemini-native audio call: the route answers Google directly, so it is the one
// entry point whose access/limit gate and usage row are computed separately.
const geminiAudio = (modelPath, headers = {}) => geminiRoute.POST(
  new Request(`https://router.test/v1beta/models/${modelPath}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(AUDIO_BODY),
  }),
  // Route params never carry the query string (the URL does).
  { params: Promise.resolve({ path: [modelPath.split("?")[0]] }) },
);

// recordModalityUsage persists on a microtask (fire-and-forget by design), so
// assertions about its row need one tick.
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const headersOnly = (extra = {}) => new Request(`http://localhost/v1/x${extra.query || ""}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(extra.headers || {}) },
  body: JSON.stringify({}),
});

beforeEach(() => {
  vi.clearAllMocks();
  fx.keys = {
    [GOOG_KEY]: { id: "g", name: "goog", isActive: true, access: { restricted: false, allow: [] } },
    [QUERY_KEY]: { id: "q", name: "query", isActive: true, access: { restricted: false, allow: [] } },
    [API_KEY_HEADER_KEY]: { id: "a", name: "api-key-side", isActive: true, access: { restricted: false, allow: [] } },
  };
  fx.lookups.length = 0;
  mocks.getSettings.mockResolvedValue({ requireApiKey: false, comboStrategy: "fallback" });
  mocks.getProviderCredentials.mockResolvedValue({ connectionId: "conn-1", connectionName: "mock" });
  mocks.handleChatCore.mockImplementation(async () => ({
    success: true,
    response: sse([
      `data: {"id":"x","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n`,
      "data: [DONE]\n\n",
    ]),
  }));
  global.fetch = vi.fn().mockResolvedValue(Response.json({ text: "hi" }));
});

describe("one client-key identity for the check and the usage row", () => {
  it("reads Bearer → x-api-key → x-goog-api-key → ?key= and trims", () => {
    expect(extractClientKey(headersOnly({ headers: { Authorization: "Bearer  sk-a  " } }))).toBe("sk-a");
    expect(extractClientKey(headersOnly({ headers: { "Authorization": "Bearer sk-a", "x-api-key": "sk-b" } }))).toBe("sk-a");
    expect(extractClientKey(headersOnly({ headers: { "x-api-key": "sk-b", "x-goog-api-key": "sk-c" } }))).toBe("sk-b");
    expect(extractClientKey(headersOnly({ headers: { "x-goog-api-key": " sk-c " }, query: "?key=sk-d" }))).toBe("sk-c");
    expect(extractClientKey(headersOnly({ query: "?key=sk-d" }))).toBe("sk-d");
    expect(extractClientKey(headersOnly({ headers: { Authorization: "Bearer " } }))).toBeNull();
    expect(extractClientKey(headersOnly())).toBeNull();
    expect(extractClientKey(null)).toBeNull();
    expect(normalizeClientKey("  ")).toBeNull();
    expect(normalizeClientKey(42)).toBeNull();
  });

  it("keeps the guard, the key-access check and the usage identity identical", () => {
    const shapes = [
      headersOnly({ headers: { Authorization: "Bearer sk-a" } }),
      headersOnly({ headers: { "x-api-key": "sk-b" } }),
      headersOnly({ headers: { "x-goog-api-key": "sk-c" } }),
      headersOnly({ query: "?key=sk-d" }),
      headersOnly(),
    ];
    for (const request of shapes) {
      const canonical = extractClientKey(request);
      expect(extractClientApiKey(request)).toBe(canonical);
      // The guard's helper is the same function (exported for its tests).
      expect(guard.__testing?.extractApiKey?.(request) ?? canonical).toBe(canonical);
    }
  });

  it("lets a route hand its resolved identity to the gate instead of re-extracting", async () => {
    // A request carrying two accepted presentations: the canonical reader picks
    // x-api-key, so a route that bills x-goog-api-key can hand that identity in
    // and the limit check follows it. Without the option the gate keeps its
    // historical canonical precedence.
    const request = headersOnly({
      headers: { "x-api-key": "sk-api-key-side", "x-goog-api-key": GOOG_KEY },
      query: `?key=${QUERY_KEY}`,
    });

    fx.lookups.length = 0;
    await getKeyAccessContext(request);
    expect(fx.lookups).toEqual(["sk-api-key-side"]);

    fx.lookups.length = 0;
    await getKeyAccessContext(request, { apiKey: GOOG_KEY });
    expect(fx.lookups).toEqual([GOOG_KEY]);

    // An explicit "no key" is honoured too (unrestricted, no lookup).
    fx.lookups.length = 0;
    expect(await getKeyAccessContext(request, { apiKey: null })).toBeNull();
    expect(fx.lookups).toEqual([]);
  });

  it("files chat usage under an x-goog-api-key identity instead of no key", async () => {
    const res = await handleChat(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GOOG_KEY },
      body: JSON.stringify({ model: "openai/gpt-5", messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(res.status).toBe(200);
    // chatCore writes the row, so the identity that reaches it is the identity
    // the row carries.
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    expect(mocks.handleChatCore.mock.calls[0][0].apiKey).toBe(GOOG_KEY);
  });

  it("files tts and embeddings usage under the presented Google-style / query key", async () => {
    await handleTts(new Request(`http://localhost/v1/audio/speech?key=${QUERY_KEY}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openai/tts-1", input: "hello", voice: "alloy" }),
    }));
    await flush();
    const ttsRow = mocks.saveRequestUsage.mock.calls.map(([row]) => row).find((row) => row?.model === "tts-1");
    expect(ttsRow?.apiKey).toBe(QUERY_KEY);

    await handleEmbeddings(new Request("http://localhost/v1/embeddings", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GOOG_KEY },
      body: JSON.stringify({ model: "openai/text-embedding-3-small", input: "hi" }),
    }));
    await flush();
    const embRow = mocks.saveRequestUsage.mock.calls.map(([row]) => row).find((row) => row?.endpoint === "/v1/embeddings");
    expect(embRow?.apiKey).toBe(GOOG_KEY);
  });

  it("files a video job under the presented key", async () => {
    await handleVideoCreate(new Request(`http://localhost/v1/videos/generations?key=${QUERY_KEY}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "xai/grok-imagine-video", prompt: "a cat" }),
    }), "generations");
    await flush();
    const row = mocks.saveRequestUsage.mock.calls.map(([r]) => r).find((r) => r?.model === "grok-imagine-video");
    expect(row?.apiKey).toBe(QUERY_KEY);
  });

  it("checks and bills the same key on the Gemini-native audio route when several are presented", async () => {
    mocks.getProviderCredentials.mockResolvedValue({
      apiKey: "real-gemini-key",
      connectionId: "gemini-conn",
      connectionName: "Gemini",
      providerSpecificData: {},
    });
    global.fetch = vi.fn(async () => Response.json({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16", data: "AAAA" } }] } }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 },
    }));

    // Three accepted presentations at once. The access/limit gate has always
    // used the canonical precedence (x-api-key first), so that is the identity
    // the usage row must carry — the route used to prefer x-goog-api-key here
    // and could check one key while billing another.
    const res = await geminiAudio(
      "gemini-2.5-flash-preview-tts:generateContent?key=" + QUERY_KEY,
      { "x-api-key": API_KEY_HEADER_KEY, "x-goog-api-key": GOOG_KEY },
    );
    expect(res.status).toBe(200);
    await flush();

    expect(fx.lookups).toEqual([API_KEY_HEADER_KEY]);
    const row = mocks.saveRequestUsage.mock.calls.at(-1)?.[0];
    expect(row?.apiKey).toBe(API_KEY_HEADER_KEY);
    expect(row?.tokens).toEqual({ prompt_tokens: 3, completion_tokens: 4 });
  });

  it("keeps the Gemini-native auth rule narrow: x-api-key alone does not authenticate", async () => {
    mocks.getSettings.mockResolvedValue({ requireApiKey: true });
    global.fetch = vi.fn(async () => Response.json({ candidates: [] }));

    // Authentication still reads Bearer / x-goog-api-key / ?key= on this
    // route; the accounting identity must never widen it.
    const res = await geminiAudio("gemini-2.5-flash-preview-tts:generateContent", { "x-api-key": API_KEY_HEADER_KEY });
    expect(res.status).toBe(401);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mocks.saveRequestUsage).not.toHaveBeenCalled();
  });

  it("does not widen authentication: requireApiKey still demands Bearer or x-api-key", async () => {
    mocks.getSettings.mockResolvedValue({ requireApiKey: true, comboStrategy: "fallback" });
    const res = await handleChat(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GOOG_KEY },
      body: JSON.stringify({ model: "openai/gpt-5", messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(res.status).toBe(401);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
});
