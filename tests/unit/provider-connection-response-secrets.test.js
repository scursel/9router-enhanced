import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { toProviderConnectionResponse } from "../../src/lib/providerConnectionResponse";

// Mock for PUT/POST route tests
vi.mock("@/models", () => ({
  getProviderConnections: vi.fn(),
  createProviderConnection: vi.fn(),
  getProviderNodeById: vi.fn(),
  getProviderNodes: vi.fn(),
  getProviderConnectionById: vi.fn(),
  getProxyPoolById: vi.fn(),
  updateProviderConnection: vi.fn(),
  deleteProviderConnection: vi.fn(),
}));

vi.mock("@/lib/modelSync/connectionCatalog.js", () => ({
  syncConnectionCatalog: vi.fn(async () => {}),
}));

vi.mock("open-sse/services/usage/alibabaTokenPlan.js", () => ({
  invalidateAlibabaTokenPlanCache: vi.fn(),
}));
vi.mock("@/dashboardGuard", () => ({ requireDashboardApiAccess: async () => null }));

// Mocks for GET /api/providers/client and GET /api/usage/[connectionId]
vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
}));
vi.mock("@/lib/oauth/providers", () => ({ backfillCodexEmails: vi.fn() }));
vi.mock("@/lib/usageEligibility", () => ({ isUsageEligible: () => true }));
vi.mock("open-sse/services/usage.js", () => ({ getUsageForProvider: vi.fn() }));
vi.mock("open-sse/services/tokenRefresh.js", async (importOriginal) => ({ ...(await importOriginal()), isUnrecoverableRefreshError: () => false }));
vi.mock("open-sse/executors/index.js", () => ({ getExecutor: vi.fn() }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: vi.fn() }));
vi.mock("@/shared/constants/providers", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    USAGE_APIKEY_PROVIDERS: [...(actual.USAGE_APIKEY_PROVIDERS || []), "alitp-intl", "qwencloud"],
  };
});

describe("toProviderConnectionResponse secrets redaction", () => {
  it("should redact cookie from providerSpecificData", () => {
    const connection = {
      id: "test-1",
      provider: "iflow",
      apiKey: "test-key",
      providerSpecificData: {
        cookie: "secret-cookie-value",
        baseUrl: "https://api.iflow.com",
      },
    };
    const result = toProviderConnectionResponse(connection);
    expect(result.providerSpecificData).toBeDefined();
    expect(result.providerSpecificData.cookie).toBeUndefined();
    expect(result.providerSpecificData.baseUrl).toBe("https://api.iflow.com");
  });

  it("should redact quotaCookie from providerSpecificData", () => {
    const connection = {
      id: "test-2",
      provider: "xiaomi-mimo",
      apiKey: "test-key",
      providerSpecificData: {
        quotaCookie: "secret-quota-cookie",
        uid: "user-123",
      },
    };
    const result = toProviderConnectionResponse(connection);
    expect(result.providerSpecificData.quotaCookie).toBeUndefined();
    expect(result.providerSpecificData.uid).toBe("user-123");
  });

  it("redacts opendesignControlKey", () => {
    const connection = {
      id: "test-odc",
      provider: "opendesign-go",
      providerSpecificData: { opendesignControlKey: "odc-x", baseUrl: "https://e.x" },
    };
    const result = toProviderConnectionResponse(connection);
    expect(result.providerSpecificData.opendesignControlKey).toBeUndefined();
    expect(result.providerSpecificData.baseUrl).toBe("https://e.x");
  });

  it("redacts sessionToken for non-AWS providers", () => {
    const connection = {
      id: "test-st",
      provider: "kiro",
      providerSpecificData: { sessionToken: "s", region: "us-east-1" },
    };
    const result = toProviderConnectionResponse(connection);
    expect(result.providerSpecificData.sessionToken).toBeUndefined();
    expect(result.providerSpecificData.region).toBe("us-east-1");
  });

  it("should redact clientSecret from providerSpecificData", () => {
    const connection = {
      id: "test-3",
      provider: "kiro",
      apiKey: "test-key",
      providerSpecificData: {
        clientSecret: "secret-client-secret",
        clientId: "client-123",
        region: "us-east-1",
      },
    };
    const result = toProviderConnectionResponse(connection);
    expect(result.providerSpecificData.clientSecret).toBeUndefined();
    expect(result.providerSpecificData.clientId).toBe("client-123");
    expect(result.providerSpecificData.region).toBe("us-east-1");
  });

  it("should redact copilotToken from providerSpecificData", () => {
    const connection = {
      id: "test-4",
      provider: "github",
      apiKey: "test-key",
      providerSpecificData: {
        copilotToken: "secret-copilot-token",
        copilotTokenExpiresAt: 1234567890,
        githubUserId: "user-123",
      },
    };
    const result = toProviderConnectionResponse(connection);
    expect(result.providerSpecificData.copilotToken).toBeUndefined();
    expect(result.providerSpecificData.copilotTokenExpiresAt).toBe(1234567890);
    expect(result.providerSpecificData.githubUserId).toBe("user-123");
  });

  it("should keep connectionProxyUrl for UI display", () => {
    const connection = {
      id: "test-5",
      provider: "openai",
      apiKey: "test-key",
      providerSpecificData: {
        connectionProxyUrl: "http://user:pass@proxy.com:8080",
        connectionProxyEnabled: true,
        connectionNoProxy: "localhost",
      },
    };
    const result = toProviderConnectionResponse(connection);
    // connectionProxyUrl is NOT a secret - UI needs it for display (masked)
    expect(result.providerSpecificData.connectionProxyUrl).toBe("http://user:pass@proxy.com:8080");
    expect(result.providerSpecificData.connectionProxyEnabled).toBe(true);
    expect(result.providerSpecificData.connectionNoProxy).toBe("localhost");
  });

  it("should redact mimoPassToken but keep mimoUserId and mimoCUserId", () => {
    const connection = {
      id: "test-6",
      provider: "xiaomi-mimo",
      apiKey: "test-key",
      providerSpecificData: {
        mimoPassToken: "secret-pass-token",
        mimoUserId: "user-123",
        mimoCUserId: "cuser-456",
        uid: "user-789",
        baseUrl: "https://api.xiaomimimo.com",
      },
    };
    const result = toProviderConnectionResponse(connection);
    expect(result.providerSpecificData.mimoPassToken).toBeUndefined();
    // These are NOT secrets and should be preserved for UI matching
    expect(result.providerSpecificData.mimoUserId).toBe("user-123");
    expect(result.providerSpecificData.mimoCUserId).toBe("cuser-456");
    expect(result.providerSpecificData.uid).toBe("user-789");
    expect(result.providerSpecificData.baseUrl).toBe("https://api.xiaomimimo.com");
  });

  it("should keep non-secret fields in providerSpecificData", () => {
    const connection = {
      id: "test-7",
      provider: "kiro",
      apiKey: "test-key",
      providerSpecificData: {
        profileArn: "arn:aws:iam::123456789012:user/test",
        region: "us-east-1",
        authMethod: "api_key",
        uid: "user-123",
        baseUrl: "https://api.kiro.ai",
      },
    };
    const result = toProviderConnectionResponse(connection);
    expect(result.providerSpecificData.profileArn).toBe("arn:aws:iam::123456789012:user/test");
    expect(result.providerSpecificData.region).toBe("us-east-1");
    expect(result.providerSpecificData.authMethod).toBe("api_key");
    expect(result.providerSpecificData.uid).toBe("user-123");
    expect(result.providerSpecificData.baseUrl).toBe("https://api.kiro.ai");
  });

  it("should still redact sessionToken for AWS providers", () => {
    const connection = {
      id: "test-8",
      provider: "bedrock",
      apiKey: "test-key",
      accessToken: "access-token",
      providerSpecificData: {
        sessionToken: "secret-session-token",
        region: "us-east-1",
      },
    };
    const result = toProviderConnectionResponse(connection);
    expect(result.accessToken).toBeUndefined();
    expect(result.apiKey).toBeUndefined();
    expect(result.providerSpecificData.sessionToken).toBeUndefined();
    expect(result.providerSpecificData.region).toBe("us-east-1");
  });

  it("should handle null providerSpecificData", () => {
    const connection = {
      id: "test-9",
      provider: "openai",
      apiKey: "test-key",
      providerSpecificData: null,
    };
    const result = toProviderConnectionResponse(connection);
    expect(result.providerSpecificData).toBeUndefined();
  });

  it("should handle missing providerSpecificData", () => {
    const connection = {
      id: "test-10",
      provider: "openai",
      apiKey: "test-key",
    };
    const result = toProviderConnectionResponse(connection);
    expect(result.providerSpecificData).toBeUndefined();
  });
  it("PUT round-trip should not wipe stored secrets when client sends record back without them", async () => {
    // Configure the top-level mock for this test
    const { getProviderConnectionById, updateProviderConnection } = await import("@/models");
    const existingRow = {
      id: "test-id",
      provider: "iflow",
      providerSpecificData: {
        cookie: "stored-secret-cookie",
        baseUrl: "https://api.iflow.com",
      },
    };
    getProviderConnectionById.mockResolvedValue(existingRow);
    updateProviderConnection.mockImplementation(async (id, dataOrFn) => {
      const patch = typeof dataOrFn === "function" ? dataOrFn(existingRow) : dataOrFn;
      return patch ? { ...existingRow, ...patch, id } : null;
    });
    
    // Import the PUT handler
    const { PUT } = await import("../../src/app/api/providers/[id]/route.js");
    
    // Simulate a PUT request where client sends only non-secret fields (cookie was redacted)
    const request = {
      json: async () => ({
        providerSpecificData: {
          baseUrl: "https://api.iflow.com/v2",
        },
      }),
    };
    
    await PUT(request, { params: { id: "test-id" } });
    
    // Verify that the resulting connection data preserved the stored cookie
    const returned = await updateProviderConnection.mock.results[0].value;
    expect(returned.providerSpecificData).toEqual(
      expect.objectContaining({
        cookie: "stored-secret-cookie",
        baseUrl: "https://api.iflow.com/v2",
      }),
    );
  });
  describe("PUT secret providerSpecificData keys", () => {
    async function putSecret(provider, existingPsd, bodyPsd) {
      const { getProviderConnectionById, updateProviderConnection } = await import("@/models");
      updateProviderConnection.mockReset();
      const existingRow = {
        id: "sec-id",
        provider,
        providerSpecificData: { ...existingPsd },
      };
      getProviderConnectionById.mockResolvedValue(existingRow);
      updateProviderConnection.mockImplementation(async (id, dataOrFn) => {
        const patch = typeof dataOrFn === "function" ? dataOrFn(existingRow) : dataOrFn;
        return patch ? { ...existingRow, ...patch, id } : null;
      });
      const { PUT } = await import("../../src/app/api/providers/[id]/route.js");
      await PUT({ json: async () => ({ providerSpecificData: bodyPsd }) }, { params: { id: "sec-id" } });
      const returned = await updateProviderConnection.mock.results[0].value;
      return returned.providerSpecificData;
    }

    it.each([
      ["opendesign-go", "opendesignControlKey", "odc-x"],
      ["kiro", "sessionToken", "s"],
    ])("PUT keeps secrets sent as empty string (%s.%s)", async (provider, key, value) => {
      const saved = await putSecret(provider, { [key]: value, region: "us-east-1" }, { [key]: "" });
      expect(saved[key]).toBe(value);
      expect(saved.region).toBe("us-east-1");
    });

    it.each([
      ["opendesign-go", "opendesignControlKey", "odc-x"],
      ["kiro", "sessionToken", "s"],
    ])("PUT removes a secret sent as null (%s.%s)", async (provider, key, value) => {
      const saved = await putSecret(provider, { [key]: value, region: "us-east-1" }, { [key]: null });
      expect(Object.prototype.hasOwnProperty.call(saved, key)).toBe(false);
      expect(saved.region).toBe("us-east-1");
    });
  });

  describe("Alibaba/QwenCloud quota cookie", () => {
    it("redacts the new cookie/sec_token keys, strips nested hasQuotaCookie, and derives top-level hasQuotaCookie", () => {
      const result = toProviderConnectionResponse({
        id: "a1",
        provider: "alitp-intl",
        providerSpecificData: {
          alibabaConsoleCookie: "login_aliyunid_ticket=x",
          qwenCloudCookie: "login_qwencloud_ticket=x",
          alibabaConsoleSecToken: "tok1",
          qwenCloudSecToken: "tok2",
          hasQuotaCookie: true,
          region: "ap-southeast-1",
        },
      });
      expect(result.hasQuotaCookie).toBe(true);
      expect(result.providerSpecificData).toEqual({ region: "ap-southeast-1" });
      expect(result.providerSpecificData.hasQuotaCookie).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain("login_");
      expect(JSON.stringify(result)).not.toContain("tok1");
    });

    it("hasQuotaCookie is false for missing, empty, whitespace, Cookie:-only, or non-string cookies", () => {
      expect(toProviderConnectionResponse({ id: "a2", provider: "alitp-intl" }).hasQuotaCookie).toBe(false);
      for (const bad of ["   ", "Cookie:   ", 123, { a: 1 }]) {
        expect(
          toProviderConnectionResponse({ id: "a3", provider: "alitp-intl", providerSpecificData: { quotaCookie: bad } })
            .hasQuotaCookie
        ).toBe(false);
      }
      expect(
        toProviderConnectionResponse({ id: "a4", provider: "qwencloud", providerSpecificData: { cookie: "c=1" } })
          .hasQuotaCookie
      ).toBe(true);
    });

    it("GET /api/providers/client exposes hasQuotaCookie without leaking the cookie", async () => {
      const { getProviderConnections } = await import("@/lib/localDb");
      getProviderConnections.mockResolvedValue([
        {
          id: "c1",
          provider: "alitp-intl",
          authType: "apikey",
          providerSpecificData: { quotaCookie: "login_aliyunid_ticket=x", region: "ap-southeast-1" },
        },
        { id: "c2", provider: "qwencloud", authType: "apikey", providerSpecificData: { region: "x" } },
      ]);
      const { GET } = await import("../../src/app/api/providers/client/route.js");
      const res = await GET({ url: "http://localhost/api/providers/client" });
      const body = await res.json();
      const c1 = body.connections.find((c) => c.id === "c1");
      const c2 = body.connections.find((c) => c.id === "c2");
      expect(c1.hasQuotaCookie).toBe(true);
      expect(c2.hasQuotaCookie).toBe(false);
      expect(c1.providerSpecificData.hasQuotaCookie).toBeUndefined();
      expect(c1.providerSpecificData.quotaCookie).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain("login_aliyunid_ticket");
    });

    it("omits hasQuotaCookie for non-Alibaba web-cookie providers while still redacting cookie secrets", async () => {
      const direct = toProviderConnectionResponse({
        id: "iflow-1",
        provider: "iflow",
        authType: "apikey",
        providerSpecificData: {
          cookie: "secret-web-cookie",
          hasQuotaCookie: true,
          baseUrl: "https://api.iflow.com",
        },
      });
      expect("hasQuotaCookie" in direct).toBe(false);
      expect(direct.providerSpecificData).toEqual({ baseUrl: "https://api.iflow.com" });

      const { getProviderConnections } = await import("@/lib/localDb");
      getProviderConnections.mockResolvedValue([
        {
          id: "iflow-1",
          provider: "iflow",
          authType: "apikey",
          providerSpecificData: {
            cookie: "secret-web-cookie",
            hasQuotaCookie: true,
            baseUrl: "https://api.iflow.com",
          },
        },
      ]);
      const { GET } = await import("../../src/app/api/providers/client/route.js");
      const res = await GET({ url: "http://localhost/api/providers/client" });
      const body = await res.json();
      const row = body.connections.find((c) => c.id === "iflow-1");
      expect("hasQuotaCookie" in row).toBe(false);
      expect(row.providerSpecificData.hasQuotaCookie).toBeUndefined();
      expect(row.providerSpecificData.cookie).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain("secret-web-cookie");
    });

    async function putAlibaba(body, initialPsd = { quotaCookie: "login_aliyunid_ticket=x", region: "ap-southeast-1" }) {
      const { getProviderConnectionById, updateProviderConnection } = await import("@/models");
      updateProviderConnection.mockReset();
      const existingRow = {
        id: "ali-id",
        provider: "alitp-intl",
        providerSpecificData: { ...initialPsd },
      };
      getProviderConnectionById.mockResolvedValue(existingRow);
      updateProviderConnection.mockImplementation(async (id, dataOrFn) => {
        const patch = typeof dataOrFn === "function" ? dataOrFn(existingRow) : dataOrFn;
        return patch ? { ...existingRow, ...patch, id } : null;
      });
      const { PUT } = await import("../../src/app/api/providers/[id]/route.js");
      const res = await PUT({ json: async () => body }, { params: { id: "ali-id" } });
      const json = await res.json();
      const saved = await (updateProviderConnection.mock.results[0]?.value ?? null);
      return { status: res.status, json, savedPsd: saved?.providerSpecificData };
    }

    it("PUT keeps quotaCookie on empty string, atomically clears all cookie aliases on null, and invalidates cache", async () => {
      const { invalidateAlibabaTokenPlanCache } = await import("open-sse/services/usage/alibabaTokenPlan.js");
      invalidateAlibabaTokenPlanCache.mockClear();
      const kept = await putAlibaba({ providerSpecificData: { quotaCookie: "", hasQuotaCookie: true } });
      expect(kept.status).toBe(200);
      expect(kept.savedPsd.quotaCookie).toBe("login_aliyunid_ticket=x");
      expect(kept.savedPsd.hasQuotaCookie).toBeUndefined();
      expect(invalidateAlibabaTokenPlanCache).toHaveBeenCalledWith("ali-id");

      invalidateAlibabaTokenPlanCache.mockClear();
      const removed = await putAlibaba(
        { providerSpecificData: { quotaCookie: null } },
        {
          quotaCookie: "login_aliyunid_ticket=x",
          alibabaConsoleCookie: "login_aliyunid_ticket=old",
          qwenCloudCookie: "login_qwencloud_ticket=old",
          cookie: "legacy=1",
          alibabaConsoleSecToken: "sec1",
          qwenCloudSecToken: "sec2",
          region: "ap-southeast-1",
        },
      );
      expect(removed.status).toBe(200);
      for (const k of ["quotaCookie", "alibabaConsoleCookie", "qwenCloudCookie", "cookie", "alibabaConsoleSecToken", "qwenCloudSecToken"]) {
        expect(Object.prototype.hasOwnProperty.call(removed.savedPsd, k)).toBe(false);
      }
      expect(removed.savedPsd.region).toBe("ap-southeast-1");
      expect(removed.json.connection.hasQuotaCookie).toBe(false);
      expect(invalidateAlibabaTokenPlanCache).toHaveBeenCalledWith("ali-id");

      // Setting canonical quotaCookie drops older aliases so revoked alias cannot resurface
      const replaced = await putAlibaba(
        { providerSpecificData: { quotaCookie: "Cookie: login_aliyunid_ticket=new" } },
        { alibabaConsoleCookie: "login_aliyunid_ticket=old", region: "ap-southeast-1" },
      );
      expect(replaced.status).toBe(200);
      expect(replaced.savedPsd.quotaCookie).toBe("login_aliyunid_ticket=new");
      expect(replaced.savedPsd.alibabaConsoleCookie).toBeUndefined();
    });

    it("PUT rejects invalid/blank quotaCookie and combined localBalanceAction with HTTP 400", async () => {
      for (const bad of ["   ", "Cookie:  ", "a=1\r\n", 42]) {
        const res = await putAlibaba({ providerSpecificData: { quotaCookie: bad } });
        expect(res.status).toBe(400);
      }
      const combo = await putAlibaba({
        localBalanceAction: { type: "topup", amount: 10 },
        providerSpecificData: { quotaCookie: null },
      });
      expect(combo.status).toBe(400);
    });

    it("POST /api/providers rejects invalid cookie and strips nested hasQuotaCookie", async () => {
      const { createProviderConnection } = await import("@/models");
      createProviderConnection.mockReset();
      createProviderConnection.mockImplementation(async (data) => ({ id: "new-ali", ...data }));
      const { POST } = await import("../../src/app/api/providers/route.js");

      const badRes = await POST(
        new Request("http://localhost/api/providers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            provider: "alitp-intl",
            apiKey: "sk-x",
            name: "Alibaba",
            providerSpecificData: { quotaCookie: "bad\r\ncookie" },
          }),
        }),
      );
      expect(badRes.status).toBe(400);

      const okRes = await POST(
        new Request("http://localhost/api/providers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            provider: "alitp-intl",
            apiKey: "sk-x",
            name: "Alibaba",
            providerSpecificData: {
              quotaCookie: "Cookie: login_aliyunid_ticket=x",
              cookie: "old=1",
              hasQuotaCookie: true,
            },
          }),
        }),
      );
      expect(okRes.status).toBe(201);
      const savedData = createProviderConnection.mock.calls[0][0].providerSpecificData;
      expect(savedData.quotaCookie).toBe("login_aliyunid_ticket=x");
      expect(savedData.cookie).toBeUndefined();
      expect(savedData.hasQuotaCookie).toBeUndefined();
    });

    it("DELETE invalidates the cache only when the connection existed", async () => {
      const { deleteProviderConnection } = await import("@/models");
      const { invalidateAlibabaTokenPlanCache } = await import("open-sse/services/usage/alibabaTokenPlan.js");
      const { DELETE } = await import("../../src/app/api/providers/[id]/route.js");
      invalidateAlibabaTokenPlanCache.mockClear();
      deleteProviderConnection.mockResolvedValue(false);
      await DELETE({}, { params: { id: "gone" } });
      expect(invalidateAlibabaTokenPlanCache).not.toHaveBeenCalled();
      deleteProviderConnection.mockResolvedValue(true);
      await DELETE({}, { params: { id: "ali-id" } });
      expect(invalidateAlibabaTokenPlanCache).toHaveBeenCalledWith("ali-id");
    });

    it("check-no-secrets flags session tickets without printing the credential in output", () => {
      const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
      const script = path.join(root, "scripts/check-no-secrets.mjs");
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ticket-scan-"));
      const secretTicket = "login_aliyunid_ticket=" + "AbCdEfGhIjKlMnOpQrStUv";
      try {
        const f = path.join(dir, "leak.txt");
        fs.writeFileSync(f, `cookie: ${secretTicket}\n`);
        const res = spawnSync(process.execPath, [script, f], { encoding: "utf8", cwd: root });
        expect(res.status).not.toBe(0);
        expect(`${res.stdout}${res.stderr}`).not.toContain("AbCdEfGhIjKlMnOpQrStUv");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("GET /api/usage/[connectionId] hardening", () => {
    async function setup(provider, proxyCfg) {
      const { getProviderConnectionById } = await import("@/lib/localDb");
      const { getUsageForProvider } = await import("open-sse/services/usage.js");
      const { resolveConnectionProxyConfig } = await import("@/lib/network/connectionProxy");
      const conn = {
        id: "u1",
        provider,
        authType: "apikey",
        updatedAt: "2026-12-03T00:00:00Z",
        providerSpecificData: {
          quotaCookie: "login_aliyunid_ticket=x",
          ...(proxyCfg.proxyPoolId ? { proxyPoolId: proxyCfg.proxyPoolId } : {}),
        },
      };
      getProviderConnectionById.mockResolvedValue(conn);
      resolveConnectionProxyConfig.mockResolvedValue(proxyCfg);
      getUsageForProvider.mockReset();
      return getUsageForProvider;
    }
    const call = async () => {
      const { GET } = await import("../../src/app/api/usage/[connectionId]/route.js");
      return GET({ url: "http://localhost/api/usage/u1" }, { params: { connectionId: "u1" } });
    };

    it.each(["alitp-intl", "qwencloud"])("enforces strictProxy for %s when connection proxy enabled", async (provider) => {
      const getUsage = await setup(provider, {
        source: "legacy",
        connectionProxyEnabled: true,
        connectionProxyUrl: "http://127.0.0.1:1",
      });
      getUsage.mockResolvedValue({ quotas: {} });
      await call();
      expect(getUsage.mock.calls[0][1].strictProxy).toBe(true);
      expect(getUsage.mock.calls[0][1].unresolvedRequiredProxy).toBe(false);
    });

    it("marks unresolvedRequiredProxy and strictProxy when pool is inactive/errored for alitp-intl", async () => {
      const getUsage = await setup("alitp-intl", {
        source: "none",
        proxyPoolId: "pool-off",
        connectionProxyEnabled: false,
        connectionProxyUrl: "",
        strictProxy: false,
      });
      getUsage.mockResolvedValue({ quotas: {} });
      await call();
      expect(getUsage.mock.calls[0][1].strictProxy).toBe(true);
      expect(getUsage.mock.calls[0][1].unresolvedRequiredProxy).toBe(true);

      const getUsageErr = await setup("alitp-intl", {
        source: "error",
        proxyPoolId: null,
        connectionProxyEnabled: false,
        connectionProxyUrl: "",
        strictProxy: false,
      });
      getUsageErr.mockResolvedValue({ quotas: {} });
      await call();
      expect(getUsageErr.mock.calls[0][1].strictProxy).toBe(true);
      expect(getUsageErr.mock.calls[0][1].unresolvedRequiredProxy).toBe(true);
    });

    it("keeps strictProxy false when connection proxy is disabled or provider is other", async () => {
      let getUsage = await setup("alitp-intl", {
        source: "none",
        connectionProxyEnabled: false,
        connectionProxyUrl: "",
      });
      getUsage.mockResolvedValue({ quotas: {} });
      await call();
      expect(getUsage.mock.calls[0][1].strictProxy).toBe(false);
      getUsage = await setup("glm", {
        source: "legacy",
        connectionProxyEnabled: true,
        connectionProxyUrl: "http://127.0.0.1:1",
      });
      getUsage.mockResolvedValue({ quotas: {} });
      await call();
      expect(getUsage.mock.calls[0][1].strictProxy).toBe(false);
    });

    it.each(["alitp-intl", "qwencloud"])("returns a generic 500 without leaking error.message or cookie for %s", async (provider) => {
      const getUsage = await setup(provider, {
        source: "none",
        connectionProxyEnabled: false,
        connectionProxyUrl: "",
      });
      getUsage.mockRejectedValue(new Error("Headers.append: login_aliyunid_ticket=x is an invalid header value"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const res = await call();
        const text = await res.text();
        expect(res.status).toBe(500);
        expect(JSON.parse(text)).toEqual({ error: "Failed to fetch usage" });
        expect(text).not.toContain("login_aliyunid_ticket");
        expect(JSON.stringify(warn.mock.calls)).not.toContain("login_aliyunid_ticket");
        expect(warn).toHaveBeenCalledWith(`[Usage] ${provider}: Error`);
      } finally {
        warn.mockRestore();
      }
    });

    it("preserves error.message on 500 for non-Alibaba providers", async () => {
      const getUsage = await setup("glm", {
        source: "none",
        connectionProxyEnabled: false,
        connectionProxyUrl: "",
      });
      getUsage.mockRejectedValue(new Error("upstream timeout"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const res = await call();
        const body = await res.json();
        expect(res.status).toBe(500);
        expect(body).toEqual({ error: "upstream timeout" });
        expect(warn).toHaveBeenCalledWith("[Usage] glm: upstream timeout");
      } finally {
        warn.mockRestore();
      }
    });
  });
});
