import dns from "node:dns";
import https from "node:https";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockRootUndiciFetch, unmockRootUndiciFetch } from "../helpers/undiciFetchMock.js";

afterEach(() => {
  vi.restoreAllMocks();
  unmockRootUndiciFetch();
  vi.resetModules();
});

describe("proxyAwareFetch: strict unresolved pool & noReplay on MITM bypass hosts", () => {
  it("refuses an unresolved strict proxy pool BEFORE MITM bypass DNS or direct egress", async () => {
    const undiciFetch = vi.fn(async () => new Response("direct", { status: 200 }));
    mockRootUndiciFetch(undiciFetch);
    const httpsReq = vi.spyOn(https, "request");

    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");

    await expect(
      proxyAwareFetch(
        "https://cloudcode-pa.googleapis.com/v1internal:generateContent",
        { method: "POST", body: "{}" },
        { strictProxy: true, proxyPoolId: "empty-pool", proxyIntended: true }
      )
    ).rejects.toThrow(/Proxy required but none resolved/);

    expect(httpsReq).not.toHaveBeenCalled();
    expect(undiciFetch).not.toHaveBeenCalled();
  });

  it("does not fall through to a second POST when noReplay=true and MITM bypass fails ambiguously", async () => {
    const undiciFetch = vi.fn(async () => new Response("second-attempt", { status: 200 }));
    mockRootUndiciFetch(undiciFetch);

    let bypassAttempts = 0;
    const mockHttpsRequest = vi.fn((_opts, _cb) => {
      bypassAttempts += 1;
      const req = new EventEmitter();
      req.write = vi.fn();
      req.end = vi.fn(() => {
        queueMicrotask(() => {
          const err = new Error("socket hang up");
          err.code = "ECONNRESET";
          req.emit("error", err);
        });
      });
      req.destroy = vi.fn();
      return req;
    });

    vi.doMock("dns", () => ({
      default: {
        Resolver: class MockResolver {
          setServers() {}
          resolve4(_host, cb) {
            cb(null, ["142.250.190.10"]);
          }
        },
      },
      Resolver: class MockResolver {
        setServers() {}
        resolve4(_host, cb) {
          cb(null, ["142.250.190.10"]);
        }
      },
    }));
    class MockSocket extends EventEmitter {
      connect(_port, _ip, cb) {
        queueMicrotask(() => cb?.());
        return this;
      }
      destroy() {}
    }
    vi.doMock("net", () => ({
      default: { Socket: MockSocket },
      Socket: MockSocket,
    }));
    vi.doMock("https", () => ({
      default: { request: mockHttpsRequest },
      request: mockHttpsRequest,
    }));

    try {
      const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");

      await expect(
        proxyAwareFetch(
          "https://cloudcode-pa.googleapis.com/v1internal:generateContent",
          { method: "POST", body: "{}", noReplay: true },
          null
        )
      ).rejects.toThrow(/socket hang up/);

      expect(mockHttpsRequest).toHaveBeenCalledTimes(1);
      expect(bypassAttempts).toBe(1);
      expect(undiciFetch).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("dns");
      vi.doUnmock("net");
      vi.doUnmock("https");
    }
  });
});
