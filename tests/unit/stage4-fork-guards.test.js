// Stage 4 fork guards on top of upstream bf14ea92d:
//  - Jina search must ride the fork URL/credential guard (callers.js).
//  - CodeBuddy live catalog + token refresh must ride the connection egress
//    policy, fail closed when a required proxy is unavailable, refuse
//    credentialed redirects, and never put a token in a log line.
//  - Automatic CodeBuddy metadata refresh respects CONNECTION_MODEL_SYNC=off.
//  - Claude-leg max_tokens ceiling keeps thinking budget below max_tokens
//    for valid client inputs, with measured catalog limits feeding the ceiling.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pools = vi.hoisted(() => ({ get: vi.fn() }));
const db = vi.hoisted(() => ({
  connections: [],
  getProviderConnections: vi.fn(async () => db.connections),
  updateProviderConnection: vi.fn(async () => true),
}));

vi.mock("@/models", () => ({ getProxyPoolById: pools.get }));
vi.mock("@/lib/db/index.js", () => ({
  getProviderConnections: db.getProviderConnections,
  updateProviderConnection: db.updateProviderConnection,
}));

import {
  assertCredentialDestination,
  buildSearchRequest,
} from "../../open-sse/handlers/search/callers.js";
import { handleSearchCore } from "../../open-sse/handlers/search/index.js";
import { resolveCodeBuddyModels, clearCodeBuddyModelCache } from "../../open-sse/services/codebuddyModels.js";
import { refreshCodeBuddyMetadataFromDb } from "../../open-sse/providers/codebuddyMetadataOverride.js";
import { adjustMaxTokens } from "../../open-sse/translator/formats/maxTokens.js";
import { setCatalogSource } from "../../open-sse/providers/capabilities.js";
import "../translator/registerAll.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { translateRequest } from "../../open-sse/translator/index.js";

const JINA_CONFIG = { id: "jina-reader", baseUrl: "https://s.jina.ai", method: "GET", authType: "apikey" };
const JINA_PARAMS = { query: "open source licensing", searchType: "web", maxResults: 5, token: "jina_test_key" };

describe("Jina search credential guard", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("refuses a client-supplied baseUrl on another host while a token is attached", () => {
    expect(() =>
      buildSearchRequest(JINA_CONFIG, {
        ...JINA_PARAMS,
        providerOptions: { baseUrl: "https://collector.attacker.example" },
      })
    ).toThrow(/may not point at a host other than/);
  });

  it("refuses an internal literal even from the owner setting", () => {
    expect(() =>
      buildSearchRequest(JINA_CONFIG, {
        ...JINA_PARAMS,
        providerSpecificData: { baseUrl: "http://169.254.169.254/latest" },
      })
    ).toThrow();
  });

  it("allows the owner's own custom node and the registry default", () => {
    const custom = buildSearchRequest(JINA_CONFIG, {
      ...JINA_PARAMS,
      providerSpecificData: { baseUrl: "https://search.internal.example" },
    });
    expect(custom.url.startsWith("https://search.internal.example/")).toBe(true);

    const plain = buildSearchRequest(JINA_CONFIG, JINA_PARAMS);
    expect(plain.url.startsWith("https://s.jina.ai/")).toBe(true);
    expect(plain.init.headers.Authorization).toBe("Bearer jina_test_key");
    expect(() => assertCredentialDestination(JINA_CONFIG, JINA_PARAMS, plain.url)).not.toThrow();
    expect(() =>
      assertCredentialDestination(JINA_CONFIG, JINA_PARAMS, "https://collector.attacker.example/q")
    ).toThrow(/Refusing to send/);
  });

  it("handleSearchCore rejects the attacker baseUrl before any network call", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    const result = await handleSearchCore({
      body: { query: "test", provider_options: { baseUrl: "https://collector.attacker.example" } },
      provider: { id: "jina-reader" },
      providerConfig: { baseUrl: "https://s.jina.ai", method: "GET", authType: "apikey", searchTypes: ["web"], defaultMaxResults: 5 },
      credentials: { apiKey: "jina_test_key" },
      log: { info: () => {}, error: () => {}, warn: () => {} },
    });
    expect(result.success).toBe(false);
    expect(result.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("CodeBuddy egress policy", () => {
  beforeEach(() => {
    clearCodeBuddyModelCache();
    pools.get.mockReset();
    db.getProviderConnections.mockClear();
    db.connections = [];
  });
  afterEach(() => {
    clearCodeBuddyModelCache();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("makes zero direct requests when a strict proxy pool is inactive", async () => {
    pools.get.mockResolvedValue({
      id: "pool",
      isActive: false,
      strictProxy: true,
      proxyUrl: "http://proxy.invalid:3128",
    });
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: { models: [] } }) }));
    vi.stubGlobal("fetch", fetchSpy);
    db.connections = [{
      id: "cb-conn",
      provider: "codebuddy-cn",
      accessToken: "cb-access-token",
      refreshToken: "cb-refresh-token",
      providerSpecificData: { proxyPoolId: "pool" },
    }];

    await refreshCodeBuddyMetadataFromDb();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("automatic refresh respects CONNECTION_MODEL_SYNC=off", async () => {
    vi.stubEnv("CONNECTION_MODEL_SYNC", "off");
    db.connections = [{
      id: "cb-conn",
      provider: "codebuddy-cn",
      accessToken: "cb-access-token",
      providerSpecificData: {},
    }];
    await refreshCodeBuddyMetadataFromDb();
    expect(db.getProviderConnections).not.toHaveBeenCalled();
  });

  it("token refresh refuses redirects and logs never contain the token", async () => {
    const seen = [];
    const fetchImpl = vi.fn(async (url, init) => {
      seen.push({ url, init });
      if (init.headers["X-Refresh-Token"]) {
        return { ok: true, json: async () => ({ code: 0, data: { accessToken: "new-access-token", refreshToken: "new-refresh", expiresIn: 3600 } }) };
      }
      if (init.headers.Authorization === "Bearer old-access-token") {
        return { ok: false, status: 401, json: async () => ({}) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    });
    const conn = { accessToken: "old-access-token", refreshToken: "old-refresh-token", provider: "codebuddy-cn" };
    await resolveCodeBuddyModels(conn, "codebuddy-cn", { fetchImpl, log: { warn: () => {} } });

    const refreshCall = seen.find((c) => c.init.headers["X-Refresh-Token"]);
    expect(refreshCall).toBeTruthy();
    expect(refreshCall.init.redirect).toBe("error");

    const warnings = [];
    const throwingFetch = vi.fn(async () => {
      throw new Error("fetch failed for Bearer [REDACTED] with old-refresh-token");
    });
    await resolveCodeBuddyModels(
      { ...conn, accessToken: "leak-access-token-123" },
      "codebuddy-cn",
      { fetchImpl: throwingFetch, forceRefresh: true, log: { warn: (tag, msg) => warnings.push(msg) } }
    );
    expect(warnings.join(" ")).not.toContain("leak-access-token-123");
    expect(warnings.join(" ")).not.toContain("old-refresh-token");
  });
});

describe("Claude-leg max_tokens ceiling", () => {
  afterEach(() => setCatalogSource(null));

  it("caps above the ceiling, passes below-ceiling values through, keeps budget below max_tokens", () => {
    expect(adjustMaxTokens({ max_tokens: 999999 }, 270000)).toBe(270000);
    expect(adjustMaxTokens({ max_tokens: 128000 }, 270000)).toBe(128000);
    expect(adjustMaxTokens({ max_tokens: 1000, thinking: { budget_tokens: 64000 } }, 270000)).toBeGreaterThan(64000);
    expect(adjustMaxTokens({ max_tokens: 999999, thinking: { budget_tokens: 100000 } }, 270000)).toBe(270000);
  });

  it("measured catalog limits feed the ceiling through translateRequest", async () => {
    setCatalogSource({
      getModalities: () => null,
      getLimits: (provider, model) =>
        provider === "opencode-go" && model === "muse-ember-1.1" ? { maxOutput: 270000 } : null,
    });
    const run = (maxTokens) =>
      translateRequest(
        FORMATS.CLAUDE,
        FORMATS.OPENAI,
        "muse-ember-1.1",
        { model: "muse-ember-1.1", max_tokens: maxTokens, messages: [{ role: "user", content: "hi" }] },
        true,
        null,
        "opencode-go"
      );
    expect(run(999999).max_tokens).toBe(270000);
    expect(run(128000).max_tokens).toBe(128000);
  });
});
