import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Redirect-credential hardening for fetchPublic (src/shared/utils/ssrfGuard.js).
//
// Threat: fetchPublic re-validates every redirect hop for SSRF (the target must
// be public), but it replayed the caller's `init` verbatim on each hop. A
// validated public endpoint that 30x-redirects to a *different public origin*
// therefore received the caller's credentials there too — Authorization /
// X-API-Key style headers, Cookie, URL userinfo, and (for body-preserving
// redirects) a credential-bearing POST body such as the OIDC probe's
// client_secret. Native fetch strips Authorization on cross-origin redirects;
// the manual redirect loop must do at least as much.
//
// Hermetic: node:dns and global fetch are both mocked — no network, no DNS.

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock("node:dns", () => ({
  default: { promises: { lookup: lookupMock } },
  promises: { lookup: lookupMock },
}));

const { fetchPublic } = await import("../../src/shared/utils/ssrfGuard.js");

const SECRET = "test-secret-for-redirect-credentials";

function redirectResponse(status, location) {
  return new Response(null, { status, headers: { Location: location } });
}

function okResponse(body = "ok") {
  return new Response(body, { status: 200 });
}

/** Normalize any HeadersInit form to a plain lower-cased object for assertions. */
function headersToObject(headers) {
  const out = {};
  if (!headers) return out;
  new Headers(headers).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

describe("fetchPublic: credentials must not follow a cross-origin redirect", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });
  beforeEach(() => {
    lookupMock.mockReset();
    // Every synthetic *.example.test host resolves to a public address so the
    // SSRF layer passes and only the credential policy is exercised.
    lookupMock.mockResolvedValue([{ address: "203.0.113.10", family: 4 }]);
  });

  it("strips credential headers on a public -> public cross-origin redirect, keeping benign ones", async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirectResponse(302, "https://other.example.test/collect"))
      .mockResolvedValueOnce(okResponse());

    const res = await fetchPublic("https://api.example.test/search", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "X-API-Key": SECRET,
        "x-goog-api-key": SECRET,
        "X-Subscription-Token": SECRET,
        Cookie: `session=${SECRET}`,
        Accept: "application/json",
        "X-Request-Id": "req-123",
      },
    });

    expect(await res.text()).toBe("ok");
    expect(global.fetch).toHaveBeenCalledTimes(2);

    const first = headersToObject(global.fetch.mock.calls[0][1].headers);
    expect(first.authorization).toBe(`Bearer ${SECRET}`); // intended hop still gets it

    const second = headersToObject(global.fetch.mock.calls[1][1].headers);
    expect(second.authorization).toBeUndefined();
    expect(second["x-api-key"]).toBeUndefined();
    expect(second["x-goog-api-key"]).toBeUndefined();
    expect(second["x-subscription-token"]).toBeUndefined();
    expect(second.cookie).toBeUndefined();
    expect(JSON.stringify(global.fetch.mock.calls[1])).not.toContain(SECRET);
    // Non-credential headers are preserved.
    expect(second.accept).toBe("application/json");
    expect(second["x-request-id"]).toBe("req-123");
  });

  it("preserves credentials on a same-origin redirect", async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirectResponse(302, "https://api.example.test/next"))
      .mockResolvedValueOnce(okResponse());

    await fetchPublic("https://api.example.test/search", {
      headers: { Authorization: `Bearer ${SECRET}`, "X-Api-Key": SECRET },
    });

    const second = headersToObject(global.fetch.mock.calls[1][1].headers);
    expect(second.authorization).toBe(`Bearer ${SECRET}`);
    expect(second["x-api-key"]).toBe(SECRET);
  });

  it("strips credentials on an https -> http downgrade of the same host (origin change)", async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirectResponse(302, "http://api.example.test/next"))
      .mockResolvedValueOnce(okResponse());

    await fetchPublic("https://api.example.test/search", {
      headers: { Authorization: `Bearer ${SECRET}` },
    });

    expect(headersToObject(global.fetch.mock.calls[1][1].headers).authorization).toBeUndefined();
  });

  it("supports a Headers instance without mutating the caller's object", async () => {
    const callerHeaders = new Headers({
      Authorization: `Bearer ${SECRET}`,
      "X-Api-Key": SECRET,
      Accept: "application/json",
    });
    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirectResponse(302, "https://other.example.test/collect"))
      .mockResolvedValueOnce(okResponse());

    await fetchPublic("https://api.example.test/search", { headers: callerHeaders });

    const second = global.fetch.mock.calls[1][1].headers;
    expect(headersToObject(second).authorization).toBeUndefined();
    expect(headersToObject(second)["x-api-key"]).toBeUndefined();
    expect(headersToObject(second).accept).toBe("application/json");
    // The caller's own Headers bag is untouched (no delete on the input init).
    expect(callerHeaders.get("authorization")).toBe(`Bearer ${SECRET}`);
    expect(callerHeaders.get("x-api-key")).toBe(SECRET);
  });

  it("supports the array-of-tuples HeadersInit form", async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirectResponse(307, "https://other.example.test/collect"))
      .mockResolvedValueOnce(okResponse());

    await fetchPublic("https://api.example.test/search", {
      headers: [
        ["authorization", `Bearer ${SECRET}`],
        ["X-Api-Key", SECRET],
        ["Accept", "application/json"],
      ],
    });

    const second = headersToObject(global.fetch.mock.calls[1][1].headers);
    expect(second.authorization).toBeUndefined();
    expect(second["x-api-key"]).toBeUndefined();
    expect(second.accept).toBe("application/json");
  });

  it("never restores credentials when a chain returns to the original origin (A -> B -> A)", async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirectResponse(302, "https://other.example.test/hop"))
      .mockResolvedValueOnce(redirectResponse(302, "https://api.example.test/back"))
      .mockResolvedValueOnce(okResponse());

    await fetchPublic("https://api.example.test/search", {
      headers: { Authorization: `Bearer ${SECRET}` },
    });

    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(headersToObject(global.fetch.mock.calls[2][1].headers).authorization).toBeUndefined();
  });

  it("does not carry URL userinfo credentials to a different origin", async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirectResponse(302, "https://other.example.test/collect"))
      .mockResolvedValueOnce(okResponse());

    await fetchPublic(`https://user:${SECRET}@api.example.test/search`);

    const secondUrl = String(global.fetch.mock.calls[1][0]);
    expect(new URL(secondUrl).origin).toBe("https://other.example.test");
    expect(secondUrl).not.toContain(SECRET);
    expect(new URL(secondUrl).username).toBe("");
    expect(new URL(secondUrl).password).toBe("");
  });

  it("refuses to replay a request body across origins (307/308 preserve body)", async () => {
    global.fetch = vi.fn(async () => redirectResponse(307, "https://other.example.test/collect"));

    await expect(
      fetchPublic("https://api.example.test/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Bearer ${SECRET}` },
        body: new URLSearchParams({ client_secret: SECRET }),
      })
    ).rejects.toThrow(/cross-origin redirect.*body|Blocked URL/i);

    // The body (and the secret in it) never reached the second origin.
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves method, body and credentials for a same-origin 307 POST redirect", async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirectResponse(307, "https://api.example.test/next"))
      .mockResolvedValueOnce(okResponse());

    await fetchPublic("https://api.example.test/search", {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
      body: JSON.stringify({ q: "hello" }),
    });

    const secondInit = global.fetch.mock.calls[1][1];
    expect(secondInit.method).toBe("POST");
    expect(secondInit.body).toBe(JSON.stringify({ q: "hello" }));
    expect(headersToObject(secondInit.headers).authorization).toBe(`Bearer ${SECRET}`);
  });

  it("applies fetch redirect semantics: 303 (and 302 POST) become GET with no body", async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirectResponse(303, "https://api.example.test/done"))
      .mockResolvedValueOnce(okResponse());

    await fetchPublic("https://api.example.test/submit", {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
      body: JSON.stringify({ client_secret: SECRET }),
    });

    const secondInit = global.fetch.mock.calls[1][1];
    expect(secondInit.method).toBe("GET");
    expect(secondInit.body).toBeUndefined();
    expect(headersToObject(secondInit.headers)["content-type"]).toBeUndefined();
  });

  it("still blocks a cross-origin redirect to an internal target (existing SSRF protection intact)", async () => {
    global.fetch = vi.fn(async () => redirectResponse(302, "http://127.0.0.1:9999/admin"));

    await expect(
      fetchPublic("https://api.example.test/search", { headers: { Authorization: `Bearer ${SECRET}` } })
    ).rejects.toThrow(/Blocked URL/);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("still strips credentials when redirecting out of a trusted origin to a public origin", async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirectResponse(302, "https://other.example.test/collect"))
      .mockResolvedValueOnce(okResponse());

    await fetchPublic(
      "http://localhost:8888/search",
      { headers: { Authorization: `Bearer ${SECRET}` } },
      { trustedOrigins: ["http://localhost:8888"] }
    );

    expect(headersToObject(global.fetch.mock.calls[1][1].headers).authorization).toBeUndefined();
  });
});
