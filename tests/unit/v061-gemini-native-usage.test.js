// The Gemini-native audio/TTS path answers Google directly (no handleChat), so
// it used to validate the client key and then write nothing: paid speech calls
// were invisible to usage, to the per-key limits and to the dashboard.
//
// Pinned here, offline (upstream fetch mocked, no real credential):
//   1. a JSON audio answer records ONE row with the provider's usageMetadata
//      (prompt + candidates + thoughts, no invented price);
//   2. a JSON answer with no usageMetadata still records one request row
//      (zero tokens, no cost field — the repo prices it, we never guess);
//   3. an SSE answer streams through byte-identical and records one row from
//      the frame that carries usageMetadata;
//   4. an SSE answer without usage still records one request row;
//   5. a cancelled stream records once, as "cancelled";
//   6. with requireApiKey on, authentication, permission and the row are ONE
//      identity: the accepted Gemini presentations are preserved, an x-api-key
//      alone is still refused, and a request whose accepted key differs from
//      the canonical (x-api-key) identity is refused instead of being billed to
//      a key that was never authenticated;
//   7. an upstream error terminal for the request writes no success row;
//   8. geminiUsageToTokens maps the provider fields without inventing tokens;
//   9. a body above JSON_PARSE_MAX_CHARS still yields the reported
//      usageMetadata (the OpenAI-only fallback used to miss it);
//  10. the LAST usage-bearing frame wins, not the first;
//  11. binary audio is forwarded byte-identical and never scanned as text.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handleChat: vi.fn(),
  getSettings: vi.fn(),
  isValidApiKey: vi.fn(),
  getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(),
  clearAccountError: vi.fn(),
  saveRequestUsage: vi.fn(async () => {}),
  getApiKeyByKey: vi.fn(async () => null),
}));

vi.mock("@/sse/handlers/chat.js", () => ({ handleChat: mocks.handleChat }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  isValidApiKey: mocks.isValidApiKey,
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: mocks.clearAccountError,
}));
vi.mock("@/lib/localDb", () => ({ getSettings: mocks.getSettings }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: mocks.saveRequestUsage }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getApiKeyByKey: mocks.getApiKeyByKey,
  getApiKeyPeriodUsage: async () => ({ cost: 0, tokens: 0 }),
}));

const { POST } = await import("../../src/app/api/v1beta/models/[...path]/route.js");
const { geminiUsageToTokens } = await import("../../src/sse/utils/mediaUsage.js");

const { TextEncoder } = globalThis;
const enc = new TextEncoder();
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const AUDIO_BODY = {
  contents: [{ parts: [{ text: "Say hello" }] }],
  generationConfig: { responseModalities: ["AUDIO"] },
};

const json = (payload, headers = {}) => new Response(JSON.stringify(payload), {
  status: 200,
  headers: { "Content-Type": "application/json", ...headers },
});

const sse = (frames) => new Response(new ReadableStream({
  start(controller) {
    for (const frame of frames) controller.enqueue(enc.encode(frame));
    controller.close();
  },
}), { status: 200, headers: { "Content-Type": "text/event-stream" } });

const call = (path, headers = {}) => POST(
  new Request(`https://router.test/v1beta/models/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(AUDIO_BODY),
  }),
  // Route params never carry the query string (the URL does).
  { params: Promise.resolve({ path: [path.split("?")[0]] }) },
);

const rows = () => mocks.saveRequestUsage.mock.calls.map(([row]) => row);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getApiKeyByKey.mockReset();
  mocks.getApiKeyByKey.mockResolvedValue(null);
  mocks.getSettings.mockResolvedValue({ requireApiKey: true });
  mocks.isValidApiKey.mockResolvedValue(true);
  mocks.getProviderCredentials.mockResolvedValue({
    apiKey: "real-gemini-key",
    connectionId: "gemini-conn-1",
    connectionName: "Gemini Test",
    providerSpecificData: {},
  });
  mocks.markAccountUnavailable.mockResolvedValue({ shouldFallback: false });
  mocks.clearAccountError.mockResolvedValue(undefined);
});

describe("Gemini-native audio records usage once per request", () => {
  it("records provider usageMetadata from a JSON answer", async () => {
    global.fetch = vi.fn(async () => json({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16", data: "AAAA" } }] } }],
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 220, thoughtsTokenCount: 9, totalTokenCount: 240 },
    }));

    const res = await call("gemini-2.5-flash-preview-tts:generateContent", { "x-goog-api-key": "client-key-json" });
    expect(res.status).toBe(200);
    await flush();

    const recorded = rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      provider: "gemini",
      model: "gemini-2.5-flash-preview-tts",
      endpoint: "/v1beta/models/gemini-2.5-flash-preview-tts:generateContent",
      connectionId: "gemini-conn-1",
      apiKey: "client-key-json",
      status: "success",
      tokens: { prompt_tokens: 11, completion_tokens: 229 },
    });
    // No price is invented here: cost is the repo's job.
    expect(recorded[0].cost).toBeUndefined();
    expect(String(recorded[0].usageEventId).length).toBeGreaterThan(10);
  });

  it("records one request row when the audio answer carries no usage at all", async () => {
    global.fetch = vi.fn(async () => json({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16", data: "AAAA" } }] } }],
    }));

    const res = await call("gemini-2.5-flash-preview-tts:generateContent", { Authorization: "Bearer client-key-bearer" });
    expect(res.status).toBe(200);
    await flush();

    const recorded = rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      provider: "gemini",
      model: "gemini-2.5-flash-preview-tts",
      apiKey: "client-key-bearer",
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
    });
  });

  it("streams SSE through unchanged and records the frame's usage", async () => {
    const frames = [
      'data: {"candidates":[{"content":{"parts":[{"text":"he"}]}}]}\r\n\r\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"llo"}]}}]}\r\n\r\n',
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":""}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":30,"totalTokenCount":37}}\r\n\r\n',
    ];
    global.fetch = vi.fn(async () => sse(frames));

    const res = await call("gemini-3.1-flash-tts-preview:streamGenerateContent", { "x-goog-api-key": "client-key-stream" });
    expect(res.status).toBe(200);
    // The client's bytes are untouched by the accounting pass-through.
    expect(await res.text()).toBe(frames.join(""));
    await flush();

    const recorded = rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      model: "gemini-3.1-flash-tts-preview",
      apiKey: "client-key-stream",
      status: "success",
      tokens: { prompt_tokens: 7, completion_tokens: 30 },
    });
  });

  it("records one row for an SSE answer without usageMetadata", async () => {
    global.fetch = vi.fn(async () => sse([
      'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\r\n\r\n',
    ]));

    const res = await call("gemini-3.1-flash-tts-preview:streamGenerateContent", { "x-goog-api-key": "client-key-stream-2" });
    await res.text();
    await flush();

    const recorded = rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0].tokens).toEqual({ prompt_tokens: 0, completion_tokens: 0 });
    expect(recorded[0].status).toBe("success");
  });

  it("records a cancelled stream once, marked cancelled", async () => {
    global.fetch = vi.fn(async () => sse([
      'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":1,"totalTokenCount":4}}\r\n\r\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"there"}]}}]}\r\n\r\n',
    ]));

    const res = await call("gemini-3.1-flash-tts-preview:streamGenerateContent", { "x-goog-api-key": "client-key-cancel" });
    const reader = res.body.getReader();
    await reader.read();
    await reader.cancel().catch(() => {});
    await flush();

    const recorded = rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ apiKey: "client-key-cancel", status: "cancelled" });
  });

  it("writes no success row when the upstream answer is an error", async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: "boom" } }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    }));

    const res = await call("gemini-2.5-flash-preview-tts:generateContent", { "x-goog-api-key": "client-key-error" });
    expect(res.status).toBe(400);
    await flush();

    expect(rows()).toHaveLength(0);
  });

  it("reads usageMetadata out of an audio answer above the JSON parse cap", async () => {
    // Bigger than JSON_PARSE_MAX_CHARS (1 MiB): the body cannot be parsed as a
    // whole, so only the token members are sliced out of it.
    const audio = "A".repeat(1_500_000);
    global.fetch = vi.fn(async () => json({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16", data: audio } }] } }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 480, thoughtsTokenCount: 8, totalTokenCount: 500 },
    }));

    const res = await call("gemini-2.5-flash-preview-tts:generateContent", { "x-goog-api-key": "client-key-large" });
    expect(res.status).toBe(200);
    await flush();

    const recorded = rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      apiKey: "client-key-large",
      tokens: { prompt_tokens: 12, completion_tokens: 488 },
    });
  });

  it("keeps the OpenAI usage reading for a large body", async () => {
    const audio = "B".repeat(1_500_000);
    global.fetch = vi.fn(async () => json({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16", data: audio } }] } }],
      usage: { prompt_tokens: 5, completion_tokens: 7 },
    }));

    const res = await call("gemini-2.5-flash-preview-tts:generateContent", { "x-goog-api-key": "client-key-large-openai" });
    expect(res.status).toBe(200);
    await flush();

    expect(rows()).toHaveLength(1);
    expect(rows()[0].tokens).toEqual({ prompt_tokens: 5, completion_tokens: 7 });
  });

  it("records the last usage-bearing SSE frame, not the first", async () => {
    global.fetch = vi.fn(async () => sse([
      'data: {"candidates":[{"content":{"parts":[{"text":"a"}]}}],"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":5,"totalTokenCount":12}}\r\n\r\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"b"}]}}]}\r\n\r\n',
      // Gemini closes with the cumulative count.
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":""}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":30,"totalTokenCount":37}}\r\n\r\n',
    ]));

    const res = await call("gemini-3.1-flash-tts-preview:streamGenerateContent", { "x-goog-api-key": "client-key-last-frame" });
    await res.text();
    await flush();

    const recorded = rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0].tokens).toEqual({ prompt_tokens: 7, completion_tokens: 30 });
  });

  it("never scans a binary audio answer, and forwards it byte-identical", async () => {
    // The bytes even contain a usage-looking string: a binary payload must not
    // be decoded as text, so it may not be counted.
    const bytes = new Uint8Array([
      ...new TextEncoder().encode('data: {"usageMetadata":{"promptTokenCount":999,"candidatesTokenCount":999}}\n'),
      0x00, 0xff, 0x10, 0x80,
    ]);
    global.fetch = vi.fn(async () => new Response(bytes, {
      status: 200,
      headers: { "Content-Type": "audio/L16" },
    }));

    const res = await call("gemini-2.5-flash-preview-tts:generateContent", { "x-goog-api-key": "client-key-binary" });
    const received = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(received)).toEqual(Array.from(bytes));
    await flush();

    const recorded = rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      apiKey: "client-key-binary",
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      status: "success",
    });
  });

  it("authenticates and bills the accepted Gemini presentations unchanged", async () => {
    const shapes = [
      { headers: { Authorization: "Bearer bearer-key" }, key: "bearer-key" },
      { headers: { "x-goog-api-key": "goog-key" }, key: "goog-key" },
      { query: "?key=query-key", key: "query-key" },
      // Surrounding whitespace is normalized once, so auth and billing still
      // see the same string.
      { headers: { "x-goog-api-key": "  padded-key  " }, key: "padded-key" },
    ];
    const checked = [];
    mocks.getApiKeyByKey.mockImplementation(async (key) => {
      checked.push(key);
      return { id: "k", name: "k", isActive: true, access: { restricted: false, allow: [] } };
    });
    global.fetch = vi.fn(async () => json({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16", data: "AAAA" } }] } }],
      usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 },
    }));

    for (const shape of shapes) {
      mocks.saveRequestUsage.mockClear();
      checked.length = 0;
      const res = await call(
        `gemini-2.5-flash-preview-tts:generateContent${shape.query || ""}`,
        shape.headers || {},
      );
      expect(res.status).toBe(200);
      await flush();
      // Same identity in the gate and in the row.
      expect(checked).toEqual([shape.key]);
      expect(rows()).toHaveLength(1);
      expect(rows()[0].apiKey).toBe(shape.key);
    }
  });

  it("refuses divergent accepted and canonical keys instead of billing an unauthenticated one", async () => {
    const checked = [];
    mocks.getApiKeyByKey.mockImplementation(async (key) => {
      checked.push(key);
      return { id: "canonical", name: "canonical", isActive: true, access: { restricted: false, allow: [] } };
    });
    // The narrow reader validates x-goog-api-key; the canonical one (which the
    // gate and the row use) would answer x-api-key.
    mocks.isValidApiKey.mockResolvedValue(true);
    global.fetch = vi.fn(async () => json({ candidates: [] }));

    for (const headers of [
      { "x-api-key": "canonical-key", "x-goog-api-key": "accepted-key" },
      { "x-api-key": "canonical-key" },
    ]) {
      checked.length = 0;
      mocks.saveRequestUsage.mockClear();
      const res = await call("gemini-2.5-flash-preview-tts:generateContent", headers);
      const body = await res.json();

      expect(res.status).toBe(401);
      expect(global.fetch).not.toHaveBeenCalled();
      // Nothing was looked up, nothing was billed.
      expect(checked).toEqual([]);
      expect(rows()).toHaveLength(0);
      if (headers["x-goog-api-key"]) {
        expect(String(body.error?.message)).toMatch(/Conflicting API keys/i);
      } else {
        expect(String(body.error?.message)).toMatch(/Missing API key/i);
      }
    }
  });

  it("accepts the same key presented twice (no false conflict)", async () => {
    const checked = [];
    mocks.getApiKeyByKey.mockImplementation(async (key) => {
      checked.push(key);
      return { id: "k", name: "k", isActive: true, access: { restricted: false, allow: [] } };
    });
    global.fetch = vi.fn(async () => json({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16", data: "AAAA" } }] } }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 },
    }));

    const res = await call(
      "gemini-2.5-flash-preview-tts:generateContent?key=same-key",
      { "x-api-key": "same-key", "x-goog-api-key": "same-key" },
    );
    expect(res.status).toBe(200);
    await flush();

    expect(checked).toEqual(["same-key"]);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].apiKey).toBe("same-key");
  });

  it("keeps the canonical key as the only identity when requireApiKey is off", async () => {
    mocks.getSettings.mockResolvedValue({ requireApiKey: false });
    const checked = [];
    mocks.getApiKeyByKey.mockImplementation(async (key) => {
      checked.push(key);
      return { id: "k", name: "k", isActive: true, access: { restricted: false, allow: [] } };
    });
    global.fetch = vi.fn(async () => json({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16", data: "AAAA" } }] } }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    }));

    // Nothing is authenticated in this mode (the guard covers remote callers),
    // so the gate and the row both use the canonical key rather than diverging.
    const res = await call(
      "gemini-2.5-flash-preview-tts:generateContent",
      { "x-api-key": "canonical-key", "x-goog-api-key": "accepted-key" },
    );
    expect(res.status).toBe(200);
    await flush();

    expect(checked).toEqual(["canonical-key"]);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].apiKey).toBe("canonical-key");
  });

  it("maps usageMetadata without inventing tokens", () => {
    expect(geminiUsageToTokens({ promptTokenCount: 5, candidatesTokenCount: 6, thoughtsTokenCount: 2, totalTokenCount: 13 }))
      .toEqual({ prompt_tokens: 5, completion_tokens: 8 });
    // Missing split: total minus prompt is the output side.
    expect(geminiUsageToTokens({ promptTokenCount: 5, totalTokenCount: 20 }))
      .toEqual({ prompt_tokens: 5, completion_tokens: 15 });
    expect(geminiUsageToTokens({ promptTokenCount: 5 })).toEqual({ prompt_tokens: 5, completion_tokens: 0 });
    expect(geminiUsageToTokens({})).toBeNull();
    expect(geminiUsageToTokens(null)).toBeNull();
    expect(geminiUsageToTokens({ promptTokenCount: -1, candidatesTokenCount: "x" })).toBeNull();
  });
});
