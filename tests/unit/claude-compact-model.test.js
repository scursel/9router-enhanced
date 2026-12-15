import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_COMPACT_HEADER,
  INTERNAL_CLIENT_HEADERS,
  stripInternalClientHeaders,
} from "open-sse/config/runtimeConfig.js";

const mocks = vi.hoisted(() => ({
  enforceKeyAccess: vi.fn(async () => null),
  getKeyAccessContext: vi.fn(async () => ({ unrestricted: false })),
  getSettings: vi.fn(async () => ({ requireApiKey: false, ccFilterNaming: false })),
  handleBypassRequest: vi.fn(() => ({ response: new Response("bypassed", { status: 200 }) })),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: mocks.getKeyAccessContext,
  enforceKeyAccess: mocks.enforceKeyAccess,
  filterAdapterModels: vi.fn((models) => models),
}));
vi.mock("open-sse/utils/bypassHandler.js", () => ({
  handleBypassRequest: mocks.handleBypassRequest,
}));
vi.mock("open-sse/services/combo.js", () => ({
  handleComboChat: vi.fn(),
  handleFusionChat: vi.fn(),
  detectRequiredCapabilities: vi.fn(() => []),
  resolveMemberDispatchOptions: vi.fn(() => ({})),
}));

const { handleChat } = await import("@/sse/handlers/chat.js");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.enforceKeyAccess.mockResolvedValue(null);
  mocks.handleBypassRequest.mockReturnValue({ response: new Response("bypassed", { status: 200 }) });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeRequest(headers = {}, url = "http://localhost:20128/v1/messages") {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "claude-cli/2.1.0",
      ...headers,
    },
    body: JSON.stringify({ model: "claude-opus-4-6[1m]", messages: [{ role: "user", content: "hi" }] }),
  });
}

describe("Claude compact model routing & internal header stripping", () => {
  it("registers CLAUDE_COMPACT_HEADER in INTERNAL_CLIENT_HEADERS and strips it case-insensitively", () => {
    expect(INTERNAL_CLIENT_HEADERS.has(CLAUDE_COMPACT_HEADER)).toBe(true);
    const cleaned = stripInternalClientHeaders({
      "X-9Router-Compact-Model": "claude-haiku-4-5",
      "x-keep": "1",
    });
    expect(cleaned).toEqual({ "x-keep": "1" });
  });

  it("enforces key access on both original and compact models and strips [1m] marker", async () => {
    const req = makeRequest({
      "X-9Router-Compact-Model": "claude-haiku-4-5[1m]",
      "X-Claude-Code-Compaction": "auto",
      "X-Claude-Code-Request-Class": "compaction",
    });
    const res = await handleChat(req);
    expect(res.status).toBe(200);
    expect(mocks.enforceKeyAccess).toHaveBeenNthCalledWith(1, expect.anything(), "claude-opus-4-6");
    expect(mocks.enforceKeyAccess).toHaveBeenNthCalledWith(2, expect.anything(), "claude-haiku-4-5");
    expect(mocks.handleBypassRequest).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-haiku-4-5" }),
      "claude-haiku-4-5",
      expect.any(String),
      false,
    );
  });

  it("rejects when compact model fails key access check", async () => {
    mocks.enforceKeyAccess
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(new Response("forbidden", { status: 403 }));
    const req = makeRequest({
      "x-9router-compact-model": "claude-haiku-4-5",
      "x-claude-code-compaction": "manual",
    });
    const res = await handleChat(req);
    expect(res.status).toBe(403);
    expect(mocks.handleBypassRequest).not.toHaveBeenCalled();
  });

  it("does not switch model when compaction trigger header is absent", async () => {
    const req = makeRequest({
      "x-9router-compact-model": "claude-haiku-4-5",
    });
    await handleChat(req);
    expect(mocks.enforceKeyAccess).toHaveBeenCalledTimes(1);
    expect(mocks.enforceKeyAccess).toHaveBeenCalledWith(expect.anything(), "claude-opus-4-6");
    expect(mocks.handleBypassRequest).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-opus-4-6" }),
      "claude-opus-4-6",
      expect.any(String),
      false,
    );
  });
});
