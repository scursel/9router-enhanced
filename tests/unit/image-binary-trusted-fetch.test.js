/**
 * Binary output for URL-only image providers, restored safely.
 *
 * Follow-up to huggingface-kontext-binary-url-guard.test.js (imageG), which
 * stopped the core from fetching provider-returned URLs at all. That closed
 * the SSRF oracle but also dropped the original upstream behaviour
 * (`urlToBase64(first.url)` in 17427458) for every URL-only provider.
 * This file pins the middle ground:
 *
 *  - an http(s) result URL is fetched for `?response_format=binary` ONLY
 *    when its exact origin is trusted — operator-configured via
 *    `IMAGE_BINARY_TRUSTED_ORIGINS`, or the origin of the provider endpoint
 *    this deployment already calls (e.g. api.cloudflare.com);
 *  - the fetch goes through the shared SSRF guard (literal + DNS-resolved
 *    IP checks), follows NO redirects, sends NO credentials, and is bounded
 *    by timeout, size cap, and an image-signature check;
 *  - with no trusted origin, or on any refusal, the safe JSON fallback
 *    (`data[].url`) is returned and nothing is fetched;
 *  - the Cloudflare *input* path (client-supplied image URL in
 *    `resolveImageInput`) uses the same hardened `urlToBase64`, so a
 *    metadata/loopback/redirect-to-private target is rejected before any
 *    request is made.
 *
 * Everything is mocked; literal public IPs are used for image URLs so no
 * DNS lookup is needed (the one hostname case, api.cloudflare.com, passes
 * through the guard's fail-open-on-resolution-error path when offline).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleImageGenerationCore } from "../../open-sse/handlers/imageGenerationCore.js";
import cloudflareAi from "../../open-sse/handlers/imageProviders/cloudflareAi.js";
import {
  urlToBase64,
  fetchTrustedImageBase64,
  getBinaryTrustedOrigins,
  normalizeTrustedOrigins,
  isTrustedImageOrigin,
} from "../../open-sse/handlers/imageProviders/_base.js";

const originalFetch = global.fetch;
const ORIGINAL_ENV = process.env.IMAGE_BINARY_TRUSTED_ORIGINS;
const CREDS = { apiKey: "test-token" };
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfEU5ErkJggg==";
const PNG_BUF = Buffer.from(PNG_B64, "base64");
const PUBLIC_IP = "93.184.216.34";
const CF_MODEL = "@cf/black-forest-labs/flux-1-schnell";

function pngResponse() {
  return new Response(PNG_BUF, { headers: { "Content-Type": "image/png" } });
}

function redirectResponse(location) {
  return new Response(null, { status: 302, headers: { Location: location } });
}

// Sequential fetch mock: each call returns the next queued Response and
// records [url, init]; an unexpected extra call throws.
function mockFetchQueue(responses) {
  let index = 0;
  global.fetch = vi.fn(async (url, init) => {
    if (index >= responses.length) throw new Error(`unexpected fetch: ${url}`);
    const res = responses[index++];
    return typeof res === "function" ? res(url, init) : res;
  });
  return global.fetch;
}

function calledUrls(fetchMock) {
  return fetchMock.mock.calls.map(([u]) => String(u));
}

beforeEach(() => {
  delete process.env.IMAGE_BINARY_TRUSTED_ORIGINS;
  global.fetch = vi.fn(async () => { throw new Error("fetch must be re-mocked per test"); });
});

afterEach(() => {
  global.fetch = originalFetch;
  if (ORIGINAL_ENV === undefined) delete process.env.IMAGE_BINARY_TRUSTED_ORIGINS;
  else process.env.IMAGE_BINARY_TRUSTED_ORIGINS = ORIGINAL_ENV;
});

describe("trusted-origin config parsing", () => {
  it("no env configured trusts nothing", () => {
    expect(getBinaryTrustedOrigins()).toEqual([]);
    expect(isTrustedImageOrigin(`https://${PUBLIC_IP}/x.png`, [])).toBe(false);
  });

  it("keeps only valid http(s) origins without userinfo, deduped, path stripped", () => {
    process.env.IMAGE_BINARY_TRUSTED_ORIGINS =
      `https://${PUBLIC_IP}/some/path, https://cdn.example.com, ftp://files.example.com, ` +
      `https://user:pass@evil.example.com, https://${PUBLIC_IP}, not-a-url`;
    expect(getBinaryTrustedOrigins()).toEqual([
      `https://${PUBLIC_IP}`,
      "https://cdn.example.com",
    ]);
  });

  it("exact-origin match only: userinfo, subdomain tricks and port changes never match", () => {
    const trusted = [`https://${PUBLIC_IP}`];
    expect(isTrustedImageOrigin(`https://${PUBLIC_IP}/gen.png`, trusted)).toBe(true);
    expect(isTrustedImageOrigin(`https://user:pass@${PUBLIC_IP}/gen.png`, trusted)).toBe(false);
    expect(isTrustedImageOrigin(`https://${PUBLIC_IP}.evil.example/gen.png`, trusted)).toBe(false);
    expect(isTrustedImageOrigin(`https://${PUBLIC_IP}:8443/gen.png`, trusted)).toBe(false);
    expect(isTrustedImageOrigin(`http://${PUBLIC_IP}/gen.png`, trusted)).toBe(false);
    expect(normalizeTrustedOrigins([`https://${PUBLIC_IP}/a`, 42, null])).toEqual([`https://${PUBLIC_IP}`]);
  });
});

describe("urlToBase64 hardening (Cloudflare input path primitive)", () => {
  it("rejects credential-bearing and non-http URLs without fetching", async () => {
    await expect(urlToBase64(`https://user:pass@${PUBLIC_IP}/in.png`)).rejects.toThrow(/credentials in URL/);
    await expect(urlToBase64(`ftp://${PUBLIC_IP}/in.png`)).rejects.toThrow(/unsupported protocol/);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("rejects private/metadata literal targets before any fetch", async () => {
    await expect(urlToBase64("http://169.254.169.254/latest/meta-data")).rejects.toThrow(/Blocked URL/);
    await expect(urlToBase64("http://127.0.0.1/x.png")).rejects.toThrow(/Blocked URL/);
    await expect(urlToBase64("http://localhost:7860/in.png")).rejects.toThrow(/Blocked URL/);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("fetches a public image, sends no credentials, returns base64", async () => {
    const fetchMock = mockFetchQueue([pngResponse()]);
    const b64 = await urlToBase64(`https://${PUBLIC_IP}/in.png`);
    expect(b64).toBe(PNG_B64);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0][1];
    expect(init.headers?.Authorization).toBeUndefined();
    expect(JSON.stringify(init?.headers || {})).not.toContain("test-token");
  });

  it("refuses a redirect to a private target and never fetches it", async () => {
    const fetchMock = mockFetchQueue([redirectResponse("http://127.0.0.1/secret.png")]);
    await expect(urlToBase64(`https://${PUBLIC_IP}/in.png`)).rejects.toThrow(/Blocked URL/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(calledUrls(fetchMock).join(" ")).not.toContain("127.0.0.1");
  });

  it("enforces the size cap and the image-signature check", async () => {
    mockFetchQueue([new Response(Buffer.alloc(64))]);
    await expect(urlToBase64(`https://${PUBLIC_IP}/big.png`, { maxBytes: 16 })).rejects.toThrow(/size limit/);

    mockFetchQueue([new Response(Buffer.from("not an image"))]);
    await expect(urlToBase64(`https://${PUBLIC_IP}/evil.png`)).rejects.toThrow(/not a recognised image/);
  });

  it("enforces the timeout via AbortSignal", async () => {
    global.fetch = vi.fn((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    await expect(urlToBase64(`https://${PUBLIC_IP}/slow.png`, { timeoutMs: 25 })).rejects.toThrow();
  });
});

describe("fetchTrustedImageBase64 gate", () => {
  it("untrusted origin or empty trust list: null, no fetch", async () => {
    expect(await fetchTrustedImageBase64(`https://${PUBLIC_IP}/x.png`, [])).toBeNull();
    expect(await fetchTrustedImageBase64(`https://${PUBLIC_IP}/x.png`, ["https://cdn.example.com"])).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("trusted origin: returns base64; redirect (even to public) is refused; no credentials sent", async () => {
    const trusted = [`https://${PUBLIC_IP}`];
    const fetchMock = mockFetchQueue([pngResponse()]);
    expect(await fetchTrustedImageBase64(`https://${PUBLIC_IP}/gen.png`, trusted)).toBe(PNG_B64);
    const init = fetchMock.mock.calls[0][1];
    expect(JSON.stringify(init?.headers || {})).not.toContain("Authorization");

    global.fetch = mockFetchQueue([redirectResponse(`https://${PUBLIC_IP}/elsewhere.png`)]);
    expect(await fetchTrustedImageBase64(`https://${PUBLIC_IP}/gen.png`, trusted)).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("even a trusted metadata/literal-private origin is refused by the IP check before fetching", async () => {
    const fetchMock = mockFetchQueue([pngResponse()]);
    expect(await fetchTrustedImageBase64("https://169.254.169.254/x.png", ["https://169.254.169.254"])).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Cloudflare input path (resolveImageInput via buildBody)", () => {
  it("rejects metadata and loopback image URLs without fetching", async () => {
    await expect(cloudflareAi.buildBody(CF_MODEL, {
      prompt: "x", image: "http://169.254.169.254/latest/meta-data",
    })).rejects.toThrow(/Blocked URL/);
    await expect(cloudflareAi.buildBody(CF_MODEL, {
      prompt: "x", image: "http://localhost:7860/in.png",
    })).rejects.toThrow(/Blocked URL/);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("rejects non-http(s) schemes without fetching", async () => {
    await expect(cloudflareAi.buildBody(CF_MODEL, {
      prompt: "x", image: `ftp://${PUBLIC_IP}/in.png`,
    })).rejects.toThrow(/Unsupported image URL scheme/);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("fetches a public http(s) input image into image_b64/bytes, no credentials sent", async () => {
    const fetchMock = mockFetchQueue([pngResponse()]);
    const req = await cloudflareAi.buildBody(CF_MODEL, {
      prompt: "x", image: `https://${PUBLIC_IP}/in.png`,
    });
    expect(req.image_b64).toBe(PNG_B64);
    expect(req.image).toEqual(Array.from(PNG_BUF));
    const init = fetchMock.mock.calls[0][1];
    expect(JSON.stringify(init?.headers || {})).not.toContain("Authorization");
  });

  it("refuses a public input URL that redirects to a private target", async () => {
    const fetchMock = mockFetchQueue([redirectResponse("http://127.0.0.1/secret.png")]);
    await expect(cloudflareAi.buildBody(CF_MODEL, {
      prompt: "x", image: `https://${PUBLIC_IP}/in.png`,
    })).rejects.toThrow(/Blocked URL/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(calledUrls(fetchMock).join(" ")).not.toContain("127.0.0.1");
  });

  it("data-URI input still decodes locally with no fetch", async () => {
    const req = await cloudflareAi.buildBody(CF_MODEL, {
      prompt: "x", image: `data:image/png;base64,${PNG_B64}`,
    });
    expect(req.image_b64).toBe(PNG_B64);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe("core binaryOutput — trusted URL-only providers", () => {
  async function generateOpenAI(data, { binaryOutput = true, log = null } = {}) {
    const result = await handleImageGenerationCore({
      body: { prompt: "x" },
      modelInfo: { provider: "openai", model: "dall-e-3" },
      credentials: CREDS,
      binaryOutput,
      log,
    });
    return result;
  }

  it("trusted origin (env): URL-only result becomes raw binary bytes; provider creds never forwarded", async () => {
    process.env.IMAGE_BINARY_TRUSTED_ORIGINS = `https://${PUBLIC_IP}`;
    const url = `https://${PUBLIC_IP}/gen.png`;
    const fetchMock = mockFetchQueue([
      Response.json({ created: 123, data: [{ url }] }),
      pngResponse(),
    ]);

    const result = await generateOpenAI([{ url }]);

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.response.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await result.response.arrayBuffer()).toString("base64")).toBe(PNG_B64);
    const imageInit = fetchMock.mock.calls[1][1];
    expect(String(fetchMock.mock.calls[1][0])).toBe(url);
    expect(JSON.stringify(imageInit?.headers || {})).not.toContain(CREDS.apiKey);
    expect(JSON.stringify(imageInit?.headers || {})).not.toContain("Authorization");
  });

  it("no trusted origin configured: safe JSON fallback, image URL never fetched (imageG guarantee preserved)", async () => {
    const url = `https://${PUBLIC_IP}/gen.png`;
    const fetchMock = mockFetchQueue([Response.json({ created: 123, data: [{ url }] })]);

    const result = await generateOpenAI([{ url }]);

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.response.headers.get("content-type")).toContain("application/json");
    expect(await result.response.json()).toEqual({ created: 123, data: [{ url }] });
  });

  it("trusted origin but redirect to private: JSON fallback, private target never fetched, URL not logged", async () => {
    process.env.IMAGE_BINARY_TRUSTED_ORIGINS = `https://${PUBLIC_IP}`;
    const url = `https://${PUBLIC_IP}/gen.png`;
    const log = { debug: vi.fn(), warn: vi.fn() };
    const fetchMock = mockFetchQueue([
      Response.json({ created: 123, data: [{ url }] }),
      redirectResponse("http://169.254.169.254/latest/meta-data"),
    ]);

    const result = await generateOpenAI([{ url }], { log });

    expect(result.success).toBe(true);
    expect(result.response.headers.get("content-type")).toContain("application/json");
    expect(await result.response.json()).toMatchObject({ data: [{ url }] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(calledUrls(fetchMock).join(" ")).not.toContain("169.254.169.254");
    expect(log.warn.mock.calls.flat().join(" ")).not.toContain(PUBLIC_IP);
  });

  it("trusted literal-private origin in env is still refused by IP verification: JSON fallback, no image fetch", async () => {
    process.env.IMAGE_BINARY_TRUSTED_ORIGINS = "https://169.254.169.254";
    const url = "https://169.254.169.254/x.png";
    const fetchMock = mockFetchQueue([Response.json({ created: 123, data: [{ url }] })]);

    const result = await generateOpenAI([{ url }]);

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.response.headers.get("content-type")).toContain("application/json");
    expect(await result.response.json()).toMatchObject({ data: [{ url }] });
  });

  it("provider endpoint origin is trusted without env (Cloudflare priority): same-origin URL becomes binary", async () => {
    // No IMAGE_BINARY_TRUSTED_ORIGINS set. The cloudflare-ai endpoint
    // origin (https://api.cloudflare.com, from the registry baseUrl) is
    // the origin this deployment already calls, so a result URL on that
    // origin may be fetched through the guarded helper.
    const url = "https://api.cloudflare.com/generated/out.png";
    const fetchMock = mockFetchQueue([
      Response.json({ success: true, result: { image: url } }),
      pngResponse(),
    ]);
    const log = { debug: vi.fn(), warn: vi.fn() };

    const result = await handleImageGenerationCore({
      body: { prompt: "x" },
      modelInfo: { provider: "cloudflare-ai", model: CF_MODEL },
      credentials: { apiKey: CREDS.apiKey, providerSpecificData: { accountId: "acc123" } },
      binaryOutput: true,
      log,
    });

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toBe(url);
    expect(result.response.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await result.response.arrayBuffer()).toString("base64")).toBe(PNG_B64);
    const imageInit = fetchMock.mock.calls[1][1];
    expect(JSON.stringify(imageInit?.headers || {})).not.toContain(CREDS.apiKey);
  });

  it("Cloudflare result on a foreign origin without env trust: JSON fallback (no arbitrary download)", async () => {
    const url = `https://${PUBLIC_IP}/out.png`;
    const fetchMock = mockFetchQueue([
      Response.json({ success: true, result: { image: url } }),
    ]);

    const result = await handleImageGenerationCore({
      body: { prompt: "x" },
      modelInfo: { provider: "cloudflare-ai", model: CF_MODEL },
      credentials: { apiKey: CREDS.apiKey, providerSpecificData: { accountId: "acc123" } },
      binaryOutput: true,
      log: null,
    });

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.response.headers.get("content-type")).toContain("application/json");
    expect(await result.response.json()).toMatchObject({ data: [{ url }] });
  });
});
