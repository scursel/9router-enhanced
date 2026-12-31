import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { SAML } from "@node-saml/node-saml";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let buildSamlAuthorizeUrl;
let validateSamlResponse;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-saml-replay-"));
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

describe("SAML replay: client-controlled saml_state cookie cannot forge or revive a request id", () => {
  it("rejects an arbitrary saml_state id that was never persisted by buildSamlAuthorizeUrl", async () => {
    const settings = { samlCert: "dummy-cert", samlEntryPoint: "https://idp.invalid/sso" };
    const id = "_forged-cookie-id-1";
    const xml = Buffer.from(`<Response InResponseTo="${id}"></Response>`).toString("base64");
    await expect(
      validateSamlResponse({ headers: new Headers() }, { SAMLResponse: xml }, id, settings)
    ).rejects.toThrow(/InResponseTo mismatch/);
  });

  it("consumes the persisted request id and assertion on valid validation and rejects replay", async () => {
    const settings = {
      samlCert: "MIIDummyCertPayload0123456789abcdef0123456789abcdef0123456789abcdef",
      samlEntryPoint: "https://idp.invalid/sso",
      baseUrl: "https://sp.example.com",
    };
    const { requestId } = await buildSamlAuthorizeUrl(null, settings);
    const acsUrl = "https://sp.example.com/api/auth/saml/acs";
    const xml = Buffer.from(
      `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" InResponseTo="${requestId}" Destination="${acsUrl}"></samlp:Response>`
    ).toString("base64");

    const now = new Date();
    const notOnOrAfter = new Date(now.getTime() + 5 * 60 * 1000).toISOString();
    const spy = vi.spyOn(SAML.prototype, "validatePostResponseAsync").mockResolvedValue({
      loggedOut: false,
      profile: {
        inResponseTo: requestId,
        email: "user@example.com",
        getAssertion: () => ({
          Assertion: {
            $: { ID: "_assertion-1", IssueInstant: now.toISOString() },
            Issuer: [{ _: "https://idp.invalid" }],
            Conditions: [{ $: { NotOnOrAfter: notOnOrAfter } }],
            Subject: [{ SubjectConfirmation: [{ SubjectConfirmationData: [{ $: { InResponseTo: requestId } }] }] }],
          },
        }),
      },
    });

    try {
      const profile = await validateSamlResponse({ headers: new Headers() }, { SAMLResponse: xml }, requestId, settings);
      expect(profile.email).toBe("user@example.com");

      await expect(
        validateSamlResponse({ headers: new Headers() }, { SAMLResponse: xml }, requestId, settings)
      ).rejects.toThrow(/saml_invalid_or_used_response/);
    } finally {
      spy.mockRestore();
    }
  });
});
