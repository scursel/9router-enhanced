// Audit IMP — GET /api/providers/suggested-models must only fetch
// allowlisted configured catalogs and must validate every redirect hop
// (fetchPublic), never unrestricted fetch of a caller-supplied URL.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("next/server", () => ({
  NextResponse: {
    json(body, init = {}) {
      return new Response(JSON.stringify(body), {
        status: init.status || 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  },
}));

// fetchPublic is spied (its own guard behaviour is covered by the ssrfGuard
// suites); the stub mimics manual-redirect hop validation for private targets.
const fetchPublicSpy = vi.hoisted(() => vi.fn());
vi.mock("@/shared/utils/ssrfGuard.js", () => ({
  fetchPublic: (...args) => fetchPublicSpy(...args),
}));

const { GET } = await import("@/app/api/providers/suggested-models/route.js");

const realFetch = globalThis.fetch;
let fetchSpy;

beforeEach(() => {
  fetchSpy = vi.fn(async (url, init) => {
    const res = new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 });
    return res;
  });
  globalThis.fetch = fetchSpy;
  fetchPublicSpy.mockReset();
  fetchPublicSpy.mockImplementation(async (url, init) => {
    const res = await fetchSpy(url, { ...init, redirect: "manual" });
    const loc = res.headers?.get?.("location");
    if (loc && /(127\.0\.0\.1|169\.254\.|10\.|192\.168\.)/.test(loc)) {
      throw new Error("Blocked URL: private redirect");
    }
    return res;
  });
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const call = (url) => GET(new Request(`http://x/api/providers/suggested-models?url=${encodeURIComponent(url)}&type=openai`));

describe("suggested-models SSRF hardening", () => {
  it("non-allowlisted URL (cloud metadata) → 400, never fetched", async () => {
    const res = await call("http://169.254.169.254/latest/meta-data/");
    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fetchPublicSpy).not.toHaveBeenCalled();
  });

  it("non-allowlisted loopback URL → 400, never fetched", async () => {
    const res = await call("http://127.0.0.1:20128/api/settings");
    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("allowlisted catalog is fetched via fetchPublic (guarded), not raw fetch", async () => {
    const res = await call("https://coding.dashscope.aliyuncs.com/v1/models");
    expect(res.status).toBe(200);
    expect(fetchPublicSpy).toHaveBeenCalledTimes(1);
    expect(fetchPublicSpy.mock.calls[0][0]).toBe("https://coding.dashscope.aliyuncs.com/v1/models");
  });

  it("allowlisted catalog redirecting to a private address → hop refused, empty data", async () => {
    fetchSpy.mockResolvedValueOnce(new Response(null, {
      status: 302,
      headers: { location: "http://127.0.0.1:20128/api/settings" },
    }));
    const res = await call("https://coding.dashscope.aliyuncs.com/v1/models");
    // fetchPublic throws on the blocked hop; the route degrades to empty data.
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [] });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
