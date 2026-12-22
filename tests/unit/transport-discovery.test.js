import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pools = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/models", () => ({ getProxyPoolById: pools.get }));

import {
  buildDiscoveryProxyPolicy,
  createDiscoveryFetchImpl,
} from "@/lib/network/discoveryTransport.js";
import { resolveMiniMaxModels } from "../../open-sse/services/minimaxModels.js";

describe("discovery transport policy", () => {
  beforeEach(() => {
    pools.get.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("blocks inactive strict pools before any fetch implementation is created", async () => {
    pools.get.mockResolvedValue({
      id: "pool",
      isActive: false,
      strictProxy: true,
      proxyUrl: "http://proxy.invalid:3128",
    });
    const { policy, egressBlocked } = await buildDiscoveryProxyPolicy({ proxyPoolId: "pool" });
    expect(egressBlocked).toBe(true);
    expect(policy.strictProxy).toBe(true);
    expect(createDiscoveryFetchImpl(policy)).toBe(null);
  });

  it("routes compatible discovery through proxyAwareFetch when a pool is active", async () => {
    pools.get.mockResolvedValue({
      id: "pool",
      isActive: true,
      strictProxy: true,
      proxyUrl: "http://proxy.invalid:3128",
    });
    const { policy, egressBlocked } = await buildDiscoveryProxyPolicy({ proxyPoolId: "pool" });
    expect(egressBlocked).toBe(false);
    expect(policy).toMatchObject({
      strictProxy: true, strictTls: true, disableEnvFallback: true, requireHttpsRelay: true,
    });
    const impl = createDiscoveryFetchImpl(policy);
    expect(typeof impl).toBe("function");
    expect(impl).not.toBe(fetch);
  });

  it("does not borrow HTTPS_PROXY when strict isolation is unresolved", async () => {
    pools.get.mockResolvedValue({
      id: "pool",
      isActive: false,
      strictProxy: true,
      proxyUrl: "http://proxy.invalid:3128",
    });
    vi.stubEnv("HTTPS_PROXY", "http://environment.invalid:8080");
    const { egressBlocked } = await buildDiscoveryProxyPolicy({ proxyPoolId: "pool" });
    expect(egressBlocked).toBe(true);
  });
});

describe("MiniMax cache fingerprint", () => {
  it("does not reuse catalog cache across different noProxy rules", async () => {
    const conn = { apiKey: "fixture-cache-split", provider: "minimax" };
    const base = {
      connectionProxyUrl: "http://proxy.invalid:3128",
      connectionProxyEnabled: true,
      strictProxy: true,
      disableEnvFallback: true,
      requireHttpsRelay: true,
    };
    const fetchImpl = vi.fn(async () => Response.json({ data: [{ id: "MiniMax-A" }] }));

    await resolveMiniMaxModels(conn, fetchImpl, false, base);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    await resolveMiniMaxModels(conn, fetchImpl, false, {
      ...base,
      connectionNoProxy: "api.minimax.io",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
});
