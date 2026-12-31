import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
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

const { verifyOidcIdToken } = await import("../../src/lib/auth/oidc.js");

const ISSUER = "https://idp.example.com";
const AUDIENCE = "client-1";
const JWKS_URI = "https://idp.example.com/jwks";

let privateKey;
let jwksJson;

async function signToken(claims, { includeIat = true, includeExp = true } = {}) {
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "test-key-1" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE);
  if (includeIat) jwt.setIssuedAt();
  if (includeExp) jwt.setExpirationTime("5m");
  return jwt.sign(privateKey);
}

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  const pub = await exportJWK(pair.publicKey);
  jwksJson = JSON.stringify({ keys: [{ ...pub, kid: "test-key-1", alg: "RS256", use: "sig" }] });
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isLegacyOidcIssuer.mockResolvedValue(false);
  mocks.assertPublicUrl.mockImplementation(() => {});
  mocks.assertPublicUrlResolved.mockResolvedValue(undefined);
  mocks.directFetch.mockImplementation(async () =>
    new Response(jwksJson, { status: 200, headers: { "Content-Type": "application/json" } })
  );
});

describe("verifyOidcIdToken claim enforcement", () => {
  it("accepts a valid id_token with matching nonce, sub, iat, and exp", async () => {
    const idToken = await signToken({ sub: "user-123", nonce: "expected-nonce", email: "user@example.com" });
    const payload = await verifyOidcIdToken({
      idToken,
      issuer: ISSUER,
      audience: AUDIENCE,
      jwksUri: JWKS_URI,
      nonce: "expected-nonce",
    });
    expect(payload.sub).toBe("user-123");
    expect(payload.nonce).toBe("expected-nonce");
  });

  it("rejects an id_token with a missing nonce", async () => {
    const idToken = await signToken({ sub: "user-123" });
    await expect(
      verifyOidcIdToken({ idToken, issuer: ISSUER, audience: AUDIENCE, jwksUri: JWKS_URI, nonce: "expected-nonce" })
    ).rejects.toThrow(/nonce/i);
  });

  it("rejects an id_token with a mismatched nonce", async () => {
    const idToken = await signToken({ sub: "user-123", nonce: "wrong-nonce" });
    await expect(
      verifyOidcIdToken({ idToken, issuer: ISSUER, audience: AUDIENCE, jwksUri: JWKS_URI, nonce: "expected-nonce" })
    ).rejects.toThrow(/nonce mismatch/i);
  });

  it("rejects an id_token missing sub, iat, or exp", async () => {
    const noSub = await signToken({ nonce: "n1" });
    await expect(
      verifyOidcIdToken({ idToken: noSub, issuer: ISSUER, audience: AUDIENCE, jwksUri: JWKS_URI, nonce: "n1" })
    ).rejects.toThrow(/sub/i);

    const noIat = await signToken({ sub: "u1", nonce: "n1" }, { includeIat: false });
    await expect(
      verifyOidcIdToken({ idToken: noIat, issuer: ISSUER, audience: AUDIENCE, jwksUri: JWKS_URI, nonce: "n1" })
    ).rejects.toThrow(/iat/i);

    const noExp = await signToken({ sub: "u1", nonce: "n1" }, { includeExp: false });
    await expect(
      verifyOidcIdToken({ idToken: noExp, issuer: ISSUER, audience: AUDIENCE, jwksUri: JWKS_URI, nonce: "n1" })
    ).rejects.toThrow(/exp/i);
  });
});
