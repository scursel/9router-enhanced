import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SAML } from "@node-saml/node-saml";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let buildSamlAuthorizeUrl;
let validateSamlResponse;

const SETTINGS = {
  samlEntryPoint: "https://idp.example.com/sso",
  samlIssuer: "urn:9router:sp",
  samlCert: "MIIDummyCertPayload0123456789abcdef0123456789abcdef0123456789abcdef",
  baseUrl: "https://sp.example.com",
};

const ACS_URL = "https://sp.example.com/api/auth/saml/acs";
const b64 = (xml) => Buffer.from(xml, "utf8").toString("base64");

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-saml-hardening-codex-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  const db = await import("../../src/lib/db/index.js");
  await db.initDb();
  ({ buildSamlAuthorizeUrl, validateSamlResponse } = await import("../../src/lib/auth/saml.js"));
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("SAML XML DOM parsing & verified assertion recipient checks", () => {
  it("rejects mismatched Destination even with legal XML whitespace around '='", async () => {
    const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" InResponseTo = "req-ws-1" Destination = "https://attacker.example/api/auth/saml/acs"/>`;
    await expect(
      validateSamlResponse(null, { SAMLResponse: b64(xml) }, "req-ws-1", SETTINGS)
    ).rejects.toThrow(/Destination mismatch/);
  });

  it("rejects mismatched Recipient in a second SubjectConfirmationData node", async () => {
    const xml =
      `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" InResponseTo="req-multi-1" Destination="${ACS_URL}">` +
      `<saml:Subject>` +
      `<saml:SubjectConfirmation><saml:SubjectConfirmationData Recipient="${ACS_URL}" InResponseTo="req-multi-1"/></saml:SubjectConfirmation>` +
      `<saml:SubjectConfirmation><saml:SubjectConfirmationData Recipient = "https://attacker.example/acs" InResponseTo="req-multi-1"/></saml:SubjectConfirmation>` +
      `</saml:Subject></samlp:Response>`;

    await expect(
      validateSamlResponse(null, { SAMLResponse: b64(xml) }, "req-multi-1", SETTINGS)
    ).rejects.toThrow(/Recipient mismatch/);
  });

  it("rejects mismatched Recipient on the verified assertion inside consumeSamlLogin", async () => {
    const { requestId } = await buildSamlAuthorizeUrl(null, SETTINGS);
    const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" InResponseTo="${requestId}" Destination="${ACS_URL}"/>`;
    const now = new Date();
    const notOnOrAfter = new Date(now.getTime() + 5 * 60 * 1000).toISOString();

    const spy = vi.spyOn(SAML.prototype, "validatePostResponseAsync").mockResolvedValue({
      loggedOut: false,
      profile: {
        inResponseTo: requestId,
        email: "user@example.com",
        getAssertion: () => ({
          Assertion: {
            $: { ID: "_assertion-bad-recipient", IssueInstant: now.toISOString() },
            Issuer: [{ _: "https://idp.example.com" }],
            Conditions: [{ $: { NotOnOrAfter: notOnOrAfter } }],
            Subject: [{
              SubjectConfirmation: [
                { SubjectConfirmationData: [{ $: { InResponseTo: requestId, Recipient: ACS_URL } }] },
                { SubjectConfirmationData: [{ $: { InResponseTo: requestId, Recipient: "https://evil.example/acs" } }] },
              ],
            }],
          },
        }),
      },
    });

    try {
      await expect(
        validateSamlResponse(null, { SAMLResponse: b64(xml) }, requestId, SETTINGS)
      ).rejects.toThrow(/Recipient mismatch/);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("SAML start cookie SameSite and ACS 303 redirects", () => {
  const cookieCalls = [];

  beforeEach(() => {
    cookieCalls.length = 0;
  });

  it("sets sameSite=none + secure=true on HTTPS start and sameSite=lax on HTTP start", async () => {
    vi.resetModules();
    const set = vi.fn((name, value, opts) => cookieCalls.push({ name, value, opts }));
    vi.doMock("next/headers", () => ({ cookies: async () => ({ set }) }));
    vi.doMock("next/server", () => ({
      NextResponse: { redirect: vi.fn((url, status) => ({ url: String(url), status })) },
    }));
    vi.doMock("@/lib/auth/saml.js", () => ({
      SAML_LOGIN_TTL_SEC: 600,
      getSamlRuntimeConfig: async () => ({ enabled: true, settings: SETTINGS }),
      getSamlBaseUrl: () => "https://sp.example.com",
      buildSamlAuthorizeUrl: async () => ({ authorizeUrl: "https://idp.example.com/sso?SAMLRequest=abc", requestId: "_req-1" }),
    }));

    const { GET } = await import("../../src/app/api/auth/saml/start/route.js");

    await GET(new Request("https://sp.example.com/api/auth/saml/start", {
      headers: { "x-forwarded-proto": "https" },
    }));
    expect(cookieCalls[0].opts).toMatchObject({ httpOnly: true, secure: true, sameSite: "none" });

    await GET(new Request("http://localhost:20128/api/auth/saml/start"));
    expect(cookieCalls[1].opts).toMatchObject({ httpOnly: true, secure: false, sameSite: "lax" });

    vi.doUnmock("next/headers");
    vi.doUnmock("next/server");
    vi.doUnmock("@/lib/auth/saml.js");
  });

  it("redirects ACS POST responses with HTTP 303 (not 307)", async () => {
    vi.resetModules();
    const redirect = vi.fn((url, status) => ({ url: String(url), status }));
    vi.doMock("next/server", () => ({ NextResponse: { redirect } }));
    vi.doMock("next/headers", () => ({
      cookies: async () => ({ get: () => ({ value: "_req-1" }), delete: vi.fn() }),
    }));
    vi.doMock("@/lib/auth/saml.js", () => ({
      getSamlRuntimeConfig: async () => ({ enabled: true, settings: SETTINGS }),
      getSamlBaseUrl: () => "https://sp.example.com",
      validateSamlResponse: async () => ({ email: "user@example.com" }),
      pickSamlEmail: (p) => p.email,
      pickSamlDisplayName: () => "User",
    }));
    vi.doMock("@/lib/auth/dashboardSession", () => ({ setDashboardAuthCookie: vi.fn() }));
    vi.doMock("@/lib/auth/loginLimiter", () => ({
      checkLock: () => ({ locked: false }),
      recordFail: vi.fn(),
      recordSuccess: vi.fn(),
      getClientIp: () => "127.0.0.1",
    }));

    const { POST } = await import("../../src/app/api/auth/saml/acs/route.js");
    const req = new Request(ACS_URL, { method: "POST" });
    req.formData = async () => new Map([["SAMLResponse", "ZmFrZQ=="]]);

    const res = await POST(req);
    expect(res.status).toBe(303);
    expect(res.url).toBe("https://sp.example.com/dashboard");

    vi.doUnmock("next/server");
    vi.doUnmock("next/headers");
    vi.doUnmock("@/lib/auth/saml.js");
    vi.doUnmock("@/lib/auth/dashboardSession");
    vi.doUnmock("@/lib/auth/loginLimiter");
  });
});
