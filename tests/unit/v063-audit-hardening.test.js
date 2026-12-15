import { describe, it, expect, beforeEach, vi } from "vitest";
import { createStreamController, createDisconnectAwareStream } from "../../open-sse/utils/streamHandler.js";
import { CLAUDE_COMPACT_HEADER as RUNTIME_COMPACT_HEADER, INTERNAL_CLIENT_HEADERS } from "../../open-sse/config/runtimeConfig.js";
import { CLAUDE_COMPACT_HEADER as CLI_COMPACT_HEADER } from "../../src/shared/constants/cliTools.js";

const mocks = vi.hoisted(() => ({
  getApiKeys: vi.fn(),
  getApiKeyPeriodUsage: vi.fn(),
  getConsistentMachineId: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getApiKeys: mocks.getApiKeys,
  getApiKeyPeriodUsage: mocks.getApiKeyPeriodUsage,
  getProviderNodes: async () => [],
}));

vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));

vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: mocks.getConsistentMachineId,
}));

const { getInternalHeaders } = await import("../../src/app/api/models/test/ping.js");

describe("v0.6.3 audit hardening follow-ups (L2, L3, L4, L6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getConsistentMachineId.mockResolvedValue("cli-token");
  });

  it("L2: createDisconnectAwareStream calls handleDisconnect('downstream_closed') on already-closed controller", async () => {
    const handleDisconnect = vi.fn();
    const handleComplete = vi.fn();
    const handleError = vi.fn();
    const streamController = {
      isConnected: () => true,
      handleDisconnect,
      handleComplete,
      handleError,
    };
    const transformStream = {
      readable: {
        getReader: () => ({
          read: vi.fn().mockRejectedValue(new Error("Invalid state: Controller is already closed")),
          cancel: vi.fn().mockResolvedValue(undefined),
        }),
      },
      writable: {
        getWriter: () => ({
          abort: vi.fn().mockResolvedValue(undefined),
        }),
      },
    };

    const stream = createDisconnectAwareStream(transformStream, streamController);
    const reader = stream.getReader();
    await reader.read().catch(() => {});

    expect(handleDisconnect).toHaveBeenCalledWith("downstream_closed");
    expect(handleComplete).not.toHaveBeenCalled();
    expect(handleError).not.toHaveBeenCalled();
  });

  it("L3: createStreamController.handleError passes isError=true for upstream/stall errors and false for AbortError", () => {
    const onFinish = vi.fn();
    const onError = vi.fn();
    const ctrl1 = createStreamController({ onFinish, onError, provider: "openai", model: "gpt-4o" });
    ctrl1.handleError(new Error("stream stall timeout"));
    expect(onFinish).toHaveBeenCalledWith(true);
    expect(onError).toHaveBeenCalledTimes(1);

    const onFinish2 = vi.fn();
    const onError2 = vi.fn();
    const ctrl2 = createStreamController({ onFinish: onFinish2, onError: onError2, provider: "openai", model: "gpt-4o" });
    const abortErr = new Error("aborted");
    abortErr.name = "AbortError";
    ctrl2.handleError(abortErr);
    expect(onFinish2).toHaveBeenCalledWith(false);
    expect(onError2).not.toHaveBeenCalled();
  });

  it("L4: getInternalHeaders skips over-limit and expired keys in favor of a within-limit active key", async () => {
    mocks.getApiKeys.mockResolvedValue([
      { key: "sk-expired", name: "expired", isActive: true, expiresAt: "2020-01-01T00:00:00.000Z" },
      { key: "sk-over-limit", name: "over", isActive: true, limit: { type: "usd", value: 10, reset: "daily" } },
      { key: "sk-good", name: "good", isActive: true, limit: { type: "usd", value: 10, reset: "daily" } },
    ]);
    mocks.getApiKeyPeriodUsage.mockImplementation(async (key) => {
      if (key === "sk-over-limit") return { cost: 12, tokens: 0 };
      return { cost: 1, tokens: 0 };
    });

    const headers = await getInternalHeaders("openai/gpt-4o");
    expect(headers.Authorization).toBe("Bearer sk-good");
    expect(headers["x-9r-cli-token"]).toBe("cli-token");
  });

  it("L6: CLAUDE_COMPACT_HEADER is a single shared constant included in INTERNAL_CLIENT_HEADERS", () => {
    expect(CLI_COMPACT_HEADER).toBe(RUNTIME_COMPACT_HEADER);
    expect(INTERNAL_CLIENT_HEADERS.has(CLI_COMPACT_HEADER)).toBe(true);
  });
});
