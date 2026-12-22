// Cloudflare relay worker: upstream header denylist (037ca8f97) plus the
// fork's CF_Authorization cookie scrub and redirect:"manual".
import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const routeSrc = readFileSync(
  join(here, "../../src/app/api/proxy-pools/cloudflare-deploy/route.js"),
  "utf8"
);

function loadWorker() {
  const start = routeSrc.indexOf("const RELAY_WORKER_CODE = `");
  expect(start, "RELAY_WORKER_CODE not found in route source").toBeGreaterThanOrEqual(0);
  const bodyStart = routeSrc.indexOf("`", start) + 1;
  const bodyEnd = routeSrc.indexOf("\n`;", bodyStart);
  expect(bodyEnd).toBeGreaterThan(bodyStart);
  // Evaluate the template literal itself so its escapes resolve as in the route.
  const expr = routeSrc.slice(start, bodyEnd + 2).replace(/^const RELAY_WORKER_CODE = /, "return ");
  const code = new Function(expr)();
  return new Function(code.replace("export default", "return"))();
}

afterEach(() => vi.restoreAllMocks());

describe("Cloudflare relay worker header stripping", () => {
  it("drops cf-*, x-forwarded-*, x-real-ip, proxy-* and relay headers; forwards the rest", async () => {
    const worker = loadWorker();
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const request = {
      method: "GET",
      body: null,
      headers: new Headers({
        "x-relay-target": "https://upstream.example",
        "x-relay-path": "/v1/models",
        "cf-ray": "abc123",
        "cf-connecting-ip": "203.0.113.9",
        "cf-access-client-id": "client-id",
        "x-forwarded-for": "198.51.100.1",
        "x-forwarded-host": "evil.example",
        "x-real-ip": "198.51.100.2",
        "proxy-authorization": "Basic secret",
        "proxy-custom": "secret",
        authorization: "Bearer keep-me",
        "x-keep": "yes",
      }),
    };

    const res = await worker.fetch(request, {}, {});
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://upstream.example/v1/models");
    const names = [...init.headers.keys()].map((k) => k.toLowerCase());
    for (const banned of [
      "cf-ray", "cf-connecting-ip", "cf-access-client-id",
      "x-forwarded-for", "x-forwarded-host", "x-real-ip",
      "proxy-authorization", "proxy-custom",
      "x-relay-target", "x-relay-path",
    ]) {
      expect(names, `${banned} must not be forwarded`).not.toContain(banned);
    }
    expect(init.headers.get("authorization")).toBe("Bearer keep-me");
    expect(init.headers.get("x-keep")).toBe("yes");
  });

  it("scrubs CF_Authorization cookie but keeps other cookies", async () => {
    const worker = loadWorker();
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const request = {
      method: "GET",
      body: null,
      headers: new Headers({
        "x-relay-target": "https://upstream.example",
        cookie: "CF_Authorization=tok123; session=keep; theme=dark",
      }),
    };

    await worker.fetch(request, {}, {});
    const init = fetchMock.mock.calls[0][1];
    const cookie = init.headers.get("cookie") || "";
    expect(cookie).not.toContain("CF_Authorization=");
    expect(cookie).not.toContain("tok123");
    expect(cookie).toContain("session=keep");
    expect(cookie).toContain("theme=dark");
  });

  it("does not follow redirects (redirect: manual reaches fetch)", async () => {
    const worker = loadWorker();
    const fetchMock = vi.fn(async () =>
      new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } })
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = {
      method: "GET",
      body: null,
      headers: new Headers({ "x-relay-target": "https://upstream.example" }),
    };

    const res = await worker.fetch(request, {}, {});
    expect(res.status).toBe(302);
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
  });
});
