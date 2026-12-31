// OIDC discovery and token probing use a dedicated undici fetch with redirect: "error",
// a connect-time SSRF-guarded dispatcher, and endpoint validation on every discovered URL.
import { beforeEach, describe, it, expect, vi } from "vitest";
import { mockRootUndiciFetch } from "../helpers/undiciFetchMock.js";

const mocks = vi.hoisted(() => ({
  directFetch: vi.fn(),
  assertPublicUrl: vi.fn(),
  assertPublicUrlResolved: vi.fn(),
  isLegacyOidcIssuer: vi.fn(),
  getSettings: vi.fn(),
}));

mockRootUndiciFetch(mocks.directFetch);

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

const { fetchOidcDiscovery, probeOidcClientSecret, OidcConfigError } = await import("../../src/lib/auth/oidc.js");

const VALID_DISCOVERY = {
  issuer: "https://idp.example.com",
  authorization_endpoint: "https://idp.example.com/authorize",
  token_endpoint: "https://oauth2.idp.example.com/token",
  jwks_uri: "https://idp.example.com/jwks",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isLegacyOidcIssuer.mockResolvedValue(false);
  mocks.assertPublicUrl.mockImplementation(() => {});
  mocks.assertPublicUrlResolved.mockResolvedValue(undefined);
});

describe("fetchOidcDiscovery SSRF-hardened transport", () => {
  it("fetches discovery through undici with redirect: error, no-store, and validates all endpoints", async () => {
    mocks.directFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ ...VALID_DISCOVERY }),
    });

    const discovery = await fetchOidcDiscovery("https://idp.example.com/");

    expect(discovery.issuer).toBe("https://idp.example.com");
    expect(mocks.directFetch).toHaveBeenCalledWith(
      "https://idp.example.com/.well-known/openid-configuration",
      expect.objectContaining({
        redirect: "error",
        cache: "no-store",
        dispatcher: expect.any(Object),
      })
    );
    expect(mocks.assertPublicUrlResolved).toHaveBeenCalledWith("https://idp.example.com/");
    expect(mocks.assertPublicUrlResolved).toHaveBeenCalledWith("https://oauth2.idp.example.com/token");
  });

  it("rejects an internal issuer before calling fetch", async () => {
    mocks.assertPublicUrlResolved.mockRejectedValueOnce(new Error("Blocked URL: internal host"));

    await expect(fetchOidcDiscovery("https://127.0.0.1")).rejects.toBeInstanceOf(OidcConfigError);
    expect(mocks.directFetch).not.toHaveBeenCalled();
  });

  it("rejects a non-ok discovery response", async () => {
    mocks.directFetch.mockResolvedValue({ ok: false, status: 500, body: { cancel: vi.fn() } });

    await expect(fetchOidcDiscovery("https://idp.example.com")).rejects.toThrow(
      /Could not load the OIDC discovery document/
    );
  });
});

describe("probeOidcClientSecret SSRF-hardened transport", () => {
  it("POSTs through undici with redirect: error", async () => {
    mocks.directFetch.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: "invalid_grant", error_description: "bad code" }),
    });

    const result = await probeOidcClientSecret({
      issuerUrl: "https://idp.example.com",
      tokenEndpoint: "https://idp.example.com/token",
      clientId: "client-1",
      clientSecret: "fake-secret",
      redirectUri: "https://dashboard.example.com/api/auth/oidc/callback",
    });

    expect(mocks.directFetch).toHaveBeenCalledWith(
      "https://idp.example.com/token",
      expect.objectContaining({
        method: "POST",
        redirect: "error",
        cache: "no-store",
      })
    );
    expect(result).toMatchObject({ tested: true, valid: true });
  });

  it("skips the fetch entirely when no secret is provided", async () => {
    const result = await probeOidcClientSecret({
      issuerUrl: "https://idp.example.com",
      tokenEndpoint: "https://idp.example.com/token",
      clientId: "client-1",
      clientSecret: "",
      redirectUri: "https://dashboard.example.com/api/auth/oidc/callback",
    });

    expect(mocks.directFetch).not.toHaveBeenCalled();
    expect(result.tested).toBe(false);
  });
});
