// /api/auth/oidc/test — stored-secret scoping + SSRF guard.
//
// (a) The stored oidcClientSecret is strictly bound to the saved issuerUrl + clientId:
//     changing either without supplying a new secret fails closed (400) before any fetch.
// (b) The discovery endpoints (authorization_endpoint, token_endpoint, jwks_uri) must be
//     https and public (cross-origin https is allowed for Google-style IdPs) unless approved.
// (c) The issuer itself must pass the resolved-address SSRF guard before discovery is fetched.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockRootUndiciFetch } from "../helpers/undiciFetchMock.js";

const mocks = vi.hoisted(() => ({
  json: vi.fn(
    (body, init = {}) =>
      new Response(JSON.stringify(body), {
        status: init.status || 200,
        headers: { "Content-Type": "application/json", ...(init.headers || {}) },
      })
  ),
  cookies: vi.fn(),
  getSettings: vi.fn(),
  isLegacyOidcIssuer: vi.fn(),
  verifyDashboardAuthToken: vi.fn(),
  directFetch: vi.fn(),
  assertPublicUrl: vi.fn(),
  assertPublicUrlResolved: vi.fn(),
}));

mockRootUndiciFetch(mocks.directFetch);

vi.mock("next/server", () => ({ NextResponse: { json: mocks.json } }));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("@/lib/localDb", () => ({ getSettings: mocks.getSettings }));
vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardAuthToken: mocks.verifyDashboardAuthToken,
}));
vi.mock("@/shared/utils/ssrfGuard.js", () => ({
  assertPublicUrl: mocks.assertPublicUrl,
  assertPublicUrlResolved: mocks.assertPublicUrlResolved,
}));
vi.mock("../../src/lib/db/repos/settingsRepo.js", () => ({
  getSettings: mocks.getSettings,
  isLegacyOidcIssuer: mocks.isLegacyOidcIssuer,
  isOidcConfigured: () => true,
  OIDC_MODES: ["sso", "both"],
}));

const { POST } = await import("../../src/app/api/auth/oidc/test/route.js");

const SETTINGS = {
  requireLogin: false,
  oidcIssuerUrl: "https://idp.example.com/",
  oidcClientId: "client-1",
  oidcClientSecret: "stored-secret-value",
  oidcScopes: "openid profile email",
};

const DISCOVERY = {
  issuer: "https://idp.example.com",
  authorization_endpoint: "https://idp.example.com/authorize",
  token_endpoint: "https://oauth2.idp.example.com/token",
  jwks_uri: "https://idp.example.com/jwks",
};

async function post(body) {
  const response = await POST(
    new Request("https://dashboard.example.com/api/auth/oidc/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
  return { status: response.status, body: await response.json() };
}

function mockDiscoveryAndToken(discovery = DISCOVERY) {
  mocks.directFetch.mockImplementation(async (url, init = {}) => {
    if (String(url).endsWith("/.well-known/openid-configuration")) {
      return { ok: true, json: async () => ({ ...discovery }) };
    }
    if (init.method === "POST") {
      return {
        ok: false,
        status: 400,
        json: async () => ({ error: "invalid_grant", error_description: "bad code" }),
      };
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSettings.mockResolvedValue({ ...SETTINGS });
  mocks.isLegacyOidcIssuer.mockResolvedValue(false);
  mocks.assertPublicUrl.mockImplementation(() => {});
  mocks.assertPublicUrlResolved.mockResolvedValue(undefined);
  mockDiscoveryAndToken();
});

describe("stored client secret is strictly bound to the configured issuer and clientId", () => {
  it("refuses to send the stored secret to a different issuer", async () => {
    const result = await post({ issuerUrl: "https://evil.example.net" });

    expect(result.status).toBe(400);
    expect(mocks.directFetch).not.toHaveBeenCalled();
  });

  it("refuses to send the stored secret when the issuer path differs", async () => {
    const result = await post({ issuerUrl: "https://idp.example.com/tenant" });

    expect(result.status).toBe(400);
    expect(mocks.directFetch).not.toHaveBeenCalled();
  });

  it("refuses to send the stored secret when no issuer is configured", async () => {
    mocks.getSettings.mockResolvedValue({ ...SETTINGS, oidcIssuerUrl: "" });

    const result = await post({ issuerUrl: "https://idp.example.com" });

    expect(result.status).toBe(400);
    expect(mocks.directFetch).not.toHaveBeenCalled();
  });

  it("uses the stored secret for the configured issuer, ignoring trailing slash", async () => {
    const result = await post({ issuerUrl: "https://idp.example.com" });

    expect(result.status).toBe(200);
    const tokenCall = mocks.directFetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(tokenCall).toBeTruthy();
    expect(tokenCall[1].body.get("client_secret")).toBe("stored-secret-value");
  });

  it("uses a caller-supplied secret for a different issuer", async () => {
    mockDiscoveryAndToken({
      ...DISCOVERY,
      issuer: "https://evil.example.net",
      authorization_endpoint: "https://evil.example.net/authorize",
      token_endpoint: "https://evil.example.net/token",
      jwks_uri: "https://evil.example.net/jwks",
    });

    const result = await post({ issuerUrl: "https://evil.example.net", clientSecret: "caller-typed-secret" });

    expect(result.status).toBe(200);
    const tokenCall = mocks.directFetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(tokenCall[1].body.get("client_secret")).toBe("caller-typed-secret");
  });

  it("honours an explicit empty clientSecret instead of falling back to the stored one", async () => {
    const result = await post({ issuerUrl: "https://idp.example.com", clientSecret: "" });

    expect(result.status).toBe(200);
    expect(result.body.clientSecretTested).toBe(false);
    const tokenCall = mocks.directFetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(tokenCall).toBeUndefined();
  });
});

describe("issuer SSRF guard", () => {
  it("blocks an internal HTTP issuer before discovery is fetched", async () => {
    const result = await post({ issuerUrl: "http://127.0.0.1:8080", clientSecret: "s" });

    expect(result.status).toBe(400);
    expect(mocks.directFetch).not.toHaveBeenCalled();
  });

  it("blocks an issuer that resolves to an internal address before discovery is fetched", async () => {
    mocks.assertPublicUrlResolved.mockRejectedValueOnce(new Error("Blocked URL: internal host"));

    const result = await post({ issuerUrl: "https://idp.example.com" });

    expect(result.status).toBe(400);
    expect(mocks.directFetch).not.toHaveBeenCalled();
  });

  it("fetches discovery with redirect: error", async () => {
    await post({ issuerUrl: "https://idp.example.com" });

    expect(mocks.directFetch).toHaveBeenCalledWith(
      "https://idp.example.com/.well-known/openid-configuration",
      expect.objectContaining({ redirect: "error", cache: "no-store" })
    );
  });
});

describe("token endpoint guard", () => {
  it("requires an https token endpoint", async () => {
    mockDiscoveryAndToken({
      ...DISCOVERY,
      token_endpoint: "http://oauth2.idp.example.com/token",
    });

    const result = await post({ issuerUrl: "https://idp.example.com" });

    expect(result.status).toBe(400);
    const tokenCall = mocks.directFetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(tokenCall).toBeUndefined();
  });

  it("blocks an internal token endpoint", async () => {
    mockDiscoveryAndToken({
      ...DISCOVERY,
      token_endpoint: "https://169.254.169.254/latest/meta-data",
    });
    mocks.assertPublicUrlResolved.mockImplementation(async (url) => {
      if (String(url).includes("169.254.169.254")) throw new Error("Blocked URL: internal host");
    });

    const result = await post({ issuerUrl: "https://idp.example.com" });

    expect(result.status).toBe(400);
    const tokenCall = mocks.directFetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(tokenCall).toBeUndefined();
  });

  it("rejects a discovery document without a token endpoint", async () => {
    mockDiscoveryAndToken({
      issuer: "https://idp.example.com",
      authorization_endpoint: "https://idp.example.com/authorize",
      jwks_uri: "https://idp.example.com/jwks",
    });

    const result = await post({ issuerUrl: "https://idp.example.com" });

    expect(result.status).toBe(400);
    const tokenCall = mocks.directFetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(tokenCall).toBeUndefined();
  });

  it("allows a cross-origin token endpoint on https (Google-style IdP)", async () => {
    const result = await post({ issuerUrl: "https://idp.example.com" });

    expect(result.status).toBe(200);
    const tokenCall = mocks.directFetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(tokenCall).toBeTruthy();
  });
});
