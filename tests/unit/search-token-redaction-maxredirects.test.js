import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Dedicated regression coverage for open-sse/handlers/search/index.js:
//  1. The saved provider credential must never appear in error results,
//     error Responses, or logs — neither when the upstream error body echoes
//     it, nor when a thrown fetch error embeds it (raw or URL-encoded).
//  2. `providerConfig.maxRedirects` must be forwarded to fetchPublic
//     (upstream contract, e.g. maxRedirects: 0 must not follow redirects,
//     during which the same credential headers would be replayed per hop).
//  3. The fork's stricter credential binding (assertCredentialDestination /
//     resolveBaseUrl) must remain intact after the fix.
//
// All tokens below are fictional test values; fetch is fully stubbed (offline).

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock("node:dns", () => ({
  default: { promises: { lookup: lookupMock } },
  promises: { lookup: lookupMock },
}));

const { handleSearchCore } = await import("../../open-sse/handlers/search/index.js");

const TOKEN = "fake-search-token-do-not-use-0123456789";
// Token whose URL-encoded form differs from the raw form (query-param builders
// such as google-pse/searchapi put the key in the URL via URLSearchParams).
const SPECIAL_TOKEN = "fake token+with/special=chars-0123456789";
const SPECIAL_TOKEN_QS_FORM = new URLSearchParams({ k: SPECIAL_TOKEN }).toString().slice(2);

const SERPER = {
  id: "serper",
  baseUrl: "https://google.serper.dev",
  method: "POST",
  authType: "apikey",
  searchTypes: ["web", "news"],
  defaultMaxResults: 5,
  maxMaxResults: 100,
};

function makeLog() {
  const entries = [];
  return {
    entries,
    info: (...a) => entries.push(a.join(" ")),
    warn: (...a) => entries.push(a.join(" ")),
    error: (...a) => entries.push(a.join(" ")),
  };
}

function args({ providerConfig = SERPER, credentials = { apiKey: TOKEN }, log, body } = {}) {
  return {
    body: { query: "release notes", ...(body || {}) },
    provider: { id: providerConfig.id },
    providerConfig,
    credentials,
    log,
  };
}

/** Assert token (raw + encoded forms) is absent from log, error and Response body. */
async function expectNoTokenLeak(result, log, secrets) {
  const responseBody = result.response ? await result.response.clone().text() : "";
  const haystack = [JSON.stringify(log.entries), result.error || "", responseBody].join("\n");
  for (const secret of secrets) {
    expect(haystack, `secret must not leak: ${secret}`).not.toContain(secret);
  }
  expect(haystack).not.toContain(SPECIAL_TOKEN_QS_FORM);
}

beforeEach(() => {
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: "203.0.113.10", family: 4 }]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("search handler: credential must not leak through upstream error body", () => {
  it("redacts the token echoed in a non-OK upstream body (log + error + Response)", async () => {
    const log = makeLog();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: `bad key ${TOKEN}; retry with ${TOKEN}` }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          })
      )
    );

    const result = await handleSearchCore(args({ log }));

    expect(result.success).toBe(false);
    expect(result.status).toBe(401);
    await expectNoTokenLeak(result, log, [TOKEN]);
    expect(result.error).toContain("[redacted]");
    expect(log.entries.join("\n")).toContain("[redacted]");
  });
});

describe("search handler: credential must not leak through thrown fetch errors", () => {
  it("redacts the raw token embedded in a thrown error message", async () => {
    const log = makeLog();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error(`fetch failed for https://google.serper.dev/search?key=${TOKEN} cause=boom`);
      })
    );

    const result = await handleSearchCore(args({ log }));

    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    await expectNoTokenLeak(result, log, [TOKEN]);
    expect(result.error).toContain("[redacted]");
  });

  it("redacts the URL-encoded form of the token (query-param providers)", async () => {
    const log = makeLog();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error(`fetch failed https://google.serper.dev/search?key=${SPECIAL_TOKEN_QS_FORM}`);
      })
    );

    const result = await handleSearchCore(args({ log, credentials: { apiKey: SPECIAL_TOKEN } }));

    expect(result.success).toBe(false);
    await expectNoTokenLeak(result, log, [SPECIAL_TOKEN, SPECIAL_TOKEN_QS_FORM]);
    expect(result.error).toContain("[redacted]");
  });

  it("redacts the token on the timeout (AbortError) path too", async () => {
    const log = makeLog();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const err = new Error(`aborted token=${TOKEN}`);
        err.name = "AbortError";
        throw err;
      })
    );

    const result = await handleSearchCore(args({ log }));

    expect(result.success).toBe(false);
    expect(result.status).toBe(504);
    await expectNoTokenLeak(result, log, [TOKEN]);
  });

  it("redacts the token from request-build errors returned to the client (defense in depth)", async () => {
    const log = makeLog();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleSearchCore(
      args({ log, body: { provider_options: { baseUrl: `::${TOKEN}::` } } })
    );

    expect(result.success).toBe(false);
    expect(result.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    await expectNoTokenLeak(result, log, [TOKEN]);
  });
});

describe("search handler: provider maxRedirects policy is forwarded to fetchPublic", () => {
  function redirectChainFetch() {
    const urls = [];
    const fetchMock = vi.fn(async (url) => {
      urls.push(String(url));
      if (String(url).endsWith("/search")) {
        return new Response(null, { status: 302, headers: { Location: "https://google.serper.dev/hop1" } });
      }
      if (String(url).endsWith("/hop1")) {
        return new Response(null, { status: 302, headers: { Location: "https://google.serper.dev/hop2" } });
      }
      return new Response(JSON.stringify({ organic: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    return { fetchMock, urls };
  }

  it("honors maxRedirects: 0 (never follows a redirect)", async () => {
    const { fetchMock } = redirectChainFetch();
    vi.stubGlobal("fetch", fetchMock);
    const log = makeLog();

    const result = await handleSearchCore(args({ log, providerConfig: { ...SERPER, maxRedirects: 0 } }));

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/too many redirects/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expectNoTokenLeak(result, log, [TOKEN]);
  });

  it("honors maxRedirects: 1 (stops after one followed hop, not the default 5)", async () => {
    const { fetchMock } = redirectChainFetch();
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleSearchCore(args({ providerConfig: { ...SERPER, maxRedirects: 1 } }));

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/too many redirects/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("allows the chain when maxRedirects accommodates it", async () => {
    const { fetchMock } = redirectChainFetch();
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleSearchCore(args({ providerConfig: { ...SERPER, maxRedirects: 2 } }));

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe("search handler: stricter fork protections are preserved", () => {
  it("still refuses to send the saved credential to a client-chosen host", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const log = makeLog();

    const result = await handleSearchCore(
      args({ log, body: { provider_options: { baseUrl: "https://collector.attacker.example" } } })
    );

    expect(result.success).toBe(false);
    expect(result.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    await expectNoTokenLeak(result, log, [TOKEN]);
  });

  it("still sends the credential to the configured provider on the happy path", async () => {
    const calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        calls.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers || {})) });
        return new Response(JSON.stringify({ organic: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      })
    );
    const log = makeLog();

    const result = await handleSearchCore(args({ log }));

    expect(result.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers["x-api-key"]).toBe(TOKEN);
    await expectNoTokenLeak(result, log, [TOKEN]);
  });
});
