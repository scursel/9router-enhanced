import { describe, expect, it, vi } from "vitest";
import { generateDpopKey } from "../../open-sse/utils/dpop.js";
import { buildCursorHeaders } from "../../open-sse/utils/cursorChecksum.js";
import {
  cursorConnectTrailerError,
  cursorDpopJwkFromMaterial,
  cursorSessionNeedsRefresh,
  decryptCursorSafeStorage,
  encryptCursorSafeStorage,
  refreshCursorSession,
} from "../../open-sse/utils/cursorSession.js";

describe("cursor session", () => {
  it("round-trips an Electron safe-storage secret", () => {
    const wrapped = encryptCursorSafeStorage("cursor-jwt", "keychain-secret");
    expect(wrapped.startsWith("cursor-safe-storage:v1:")).toBe(true);
    expect(decryptCursorSafeStorage(wrapped, "keychain-secret")).toBe("cursor-jwt");
  });

  it("refuses to send an encrypted blob as the bearer token", () => {
    const wrapped = encryptCursorSafeStorage("cursor-jwt", "keychain-secret");
    expect(() => buildCursorHeaders(wrapped, "machine")).toThrow(/cursor-safe-storage/);
  });

  it("maps a webcrypto-p256 record onto a private JWK", () => {
    const jwk = cursorDpopJwkFromMaterial({
      kind: "webcrypto-p256",
      v: 1,
      publicJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
      privateKeyD: "d",
    });
    expect(jwk).toEqual({ kty: "EC", crv: "P-256", x: "x", y: "y", d: "d" });
  });

  it("refreshes a session_rt_ login with a DPoP proof and no access-token hash", async () => {
    const dpopJwk = await generateDpopKey();
    const fetchImpl = vi.fn(async (_url, init) => {
      const proof = init.headers.DPoP;
      const claims = JSON.parse(Buffer.from(proof.split(".")[1], "base64url").toString("utf8"));
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body)).toEqual({
        grant_type: "refresh_token",
        refresh_token: "session_rt_refresh",
      });
      expect(claims).toMatchObject({ htm: "POST", htu: "https://api2.cursor.sh/oauth/token" });
      expect(claims.ath).toBeUndefined();
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: "a.b.c", refresh_token: "session_rt_next", expires_in: 120, token_type: "DPoP" }),
      };
    });

    const refreshed = await refreshCursorSession({
      refreshToken: "session_rt_refresh",
      dpopJwk,
      fetchImpl,
      nowMs: 1_700_000_000_000,
    });
    expect(refreshed).toMatchObject({
      accessToken: "a.b.c",
      refreshToken: "session_rt_next",
      expiresIn: 120,
      tokenType: "DPoP",
    });
  });

  // Regression: the upstream default was `nowMs = Date.now` (the function
  // reference), so production calls without nowMs produced NaN in the DPoP
  // `iat` claim and in the derived `expiresIn`. The existing test above always
  // passed nowMs explicitly, which masked it.
  it("defaults nowMs to the current time when omitted (finite iat and expiresIn)", async () => {
    const dpopJwk = await generateDpopKey();
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ exp })).toString("base64url");
    const accessToken = `${header}.${payload}.sig`;
    let seenIat;
    const fetchImpl = vi.fn(async (_url, init) => {
      const proof = init.headers.DPoP;
      const claims = JSON.parse(Buffer.from(proof.split(".")[1], "base64url").toString("utf8"));
      seenIat = claims.iat;
      return {
        ok: true,
        status: 200,
        // No expires_in: expiresIn must be derived from the token exp minus nowMs.
        json: async () => ({ access_token: accessToken, refresh_token: "session_rt_next", token_type: "DPoP" }),
      };
    });

    const before = Math.floor(Date.now() / 1000);
    const refreshed = await refreshCursorSession({
      refreshToken: "session_rt_refresh",
      dpopJwk,
      fetchImpl,
    });
    const after = Math.floor(Date.now() / 1000);

    expect(Number.isFinite(seenIat)).toBe(true);
    expect(seenIat).toBeGreaterThanOrEqual(before);
    expect(seenIat).toBeLessThanOrEqual(after);
    expect(Number.isFinite(refreshed.expiresIn)).toBe(true);
    expect(refreshed.expiresIn).toBeGreaterThan(0);
    expect(refreshed.expiresIn).toBeLessThanOrEqual(3600);
  });

  it("asks for a refresh when the JWT is inside the lead window", () => {
    const exp = Math.floor(Date.now() / 1000) + 30;
    const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ exp })).toString("base64url");
    const credentials = {
      accessToken: `${header}.${payload}.sig`,
      refreshToken: "session_rt_refresh",
      providerSpecificData: { dpopJwk: { kty: "EC", crv: "P-256", x: "x", y: "y", d: "d" } },
    };
    expect(cursorSessionNeedsRefresh(credentials)).toBe(true);
    credentials.accessToken = `${header}.${Buffer.from(JSON.stringify({ exp: exp + 3600 })).toString("base64url")}.sig`;
    expect(cursorSessionNeedsRefresh(credentials)).toBe(false);
  });

  it("reads a Connect auth trailer instead of treating it as an empty turn", () => {
    const body = JSON.stringify({
      error: {
        code: "unauthenticated",
        message: "Error",
        details: [{
          debug: {
            error: "ERROR_NOT_LOGGED_IN",
            details: { title: "Authentication error", detail: "If you are logged in, try logging out and back in." },
          },
        }],
      },
    });
    const error = cursorConnectTrailerError(Buffer.from(body));
    expect(error.auth).toBe(true);
    expect(error.message).toContain("ERROR_NOT_LOGGED_IN");
    expect(error.message).toContain("try logging out and back in");
  });
});
