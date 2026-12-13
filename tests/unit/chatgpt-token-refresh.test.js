// B2: refreshChatgptToken must not persist request-time proxy fields
// (resolved by auth.js into providerSpecificData) back onto the connection.
// It keeps the legitimate ChatGPT metadata (clientId, scopes, ...) and
// strips every proxy key resolved at request time.
import { describe, it, expect, afterEach, vi } from "vitest";
import { refreshChatgptToken } from "../../open-sse/services/tokenRefresh/providers.js";

const REQUEST_TIME_PROXY_KEYS = [
  "connectionProxyEnabled",
  "connectionProxyUrl",
  "connectionNoProxy",
  "connectionProxyPoolId",
  "vercelRelayUrl",
  "strictProxy",
  "proxyIntended",
  "unresolvedRequiredProxy",
  "proxySource",
];

const credentials = {
  accessToken: "at-old",
  refreshToken: "rt-old",
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  providerSpecificData: {
    clientId: "oaiapp_testclient1",
    scopes: ["openid", "chatgpt.tokens.use.direct"],
    earliestRefreshAt: null,
    connectionProxyEnabled: true,
    connectionProxyUrl: "http://proxy.example:8891",
    connectionNoProxy: "localhost",
    connectionProxyPoolId: "pool-1",
    vercelRelayUrl: "https://relay.example/",
    strictProxy: true,
    proxyIntended: true,
    unresolvedRequiredProxy: true,
    proxySource: "error",
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("refreshChatgptToken — request-time proxy keys are stripped (B2)", () => {
  it("preserves ChatGPT metadata and removes request-time proxy keys on refresh", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        access_token: "at-new",
        refresh_token: "rt-new",
        expires_in: 3600,
        scope: "openid chatgpt.tokens.use.direct",
        earliest_refresh_at: 123,
      }),
    })));

    const refreshed = await refreshChatgptToken({ ...credentials }, { warn: vi.fn() });

    expect(refreshed.accessToken).toBe("at-new");
    expect(refreshed.refreshToken).toBe("rt-new");
    expect(refreshed.providerSpecificData.clientId).toBe("oaiapp_testclient1");
    expect(refreshed.providerSpecificData.scopes).toEqual(["openid", "chatgpt.tokens.use.direct"]);
    expect(refreshed.providerSpecificData.earliestRefreshAt).toBe(123);
    for (const key of REQUEST_TIME_PROXY_KEYS) {
      expect(refreshed.providerSpecificData).not.toHaveProperty(key);
    }
  });

  it("also strips request-time proxy keys on the not-yet-refreshable early return", async () => {
    const future = new Date(Date.now() + 3600_000).toISOString();
    const refreshed = await refreshChatgptToken({
      ...credentials,
      providerSpecificData: { ...credentials.providerSpecificData, earliestRefreshAt: future },
    }, { warn: vi.fn() });

    expect(refreshed.accessToken).toBe("at-old");
    expect(refreshed.providerSpecificData.clientId).toBe("oaiapp_testclient1");
    for (const key of REQUEST_TIME_PROXY_KEYS) {
      expect(refreshed.providerSpecificData).not.toHaveProperty(key);
    }
  });
});
