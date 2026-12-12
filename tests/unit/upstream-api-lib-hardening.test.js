// Backend ports from upstream 1f3117cd..17427458 in src/lib that need no
// open-sse/shared/sse dependency (see usage-release-rate-limit.test.js for
// the d70dace4 ports):
//  - providerConnectionResponse: never send the DPoP private key to clients
//  - tailscale isDaemonTunMode: pgrep without a shell (no self-match)
//  - modelCatalog build: unregistered MiniMax models take MiniMax's own
//    limits, never another provider's numbers for the same model id
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  execSync: vi.fn(() => { throw new Error("unexpected execSync"); }),
  execFileSync: vi.fn(),
  exec: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock("child_process", () => ({
  execSync: mocks.execSync,
  execFileSync: mocks.execFileSync,
  exec: mocks.exec,
  spawn: mocks.spawn,
}));
vi.mock("@/mitm/dns/dnsConfig", () => ({ execWithPassword: vi.fn() }));

const { toProviderConnectionResponse } = await import("../../src/lib/providerConnectionResponse.js");
const { isDaemonAlive } = await import("../../src/lib/tunnel/tailscale/tailscale.js");
const { build } = await import("../../src/lib/modelCatalog/sync.js");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("toProviderConnectionResponse DPoP key redaction", () => {
  it("strips dpopJwk but keeps non-secret providerSpecificData", () => {
    const result = toProviderConnectionResponse({
      id: "g1",
      provider: "google-ai-plan",
      accessToken: "fake-access",
      providerSpecificData: {
        dpopJwk: "fake-jwk-value-for-test",
        dpopNonce: "nonce-123",
        sub: "subject-1",
      },
    });
    expect(result.accessToken).toBeUndefined();
    expect(result.providerSpecificData.dpopJwk).toBeUndefined();
    expect(result.providerSpecificData.dpopNonce).toBe("nonce-123");
    expect(result.providerSpecificData.sub).toBe("subject-1");
    expect(JSON.stringify(result)).not.toContain("fake-jwk-value-for-test");
  });
});

describe("tailscale isDaemonTunMode pgrep probe", () => {
  it("invokes pgrep via execFileSync (no /bin/sh wrapper to self-match)", () => {
    mocks.execFileSync.mockReturnValue("4242 tailscaled --tun=userspace-networking\n");
    expect(isDaemonAlive()).toBe(true);
    expect(mocks.execFileSync).toHaveBeenCalledWith(
      "pgrep",
      ["-af", expect.stringContaining("tailscaled.*")],
      expect.objectContaining({ timeout: 2000 }),
    );
    const shellPgrep = mocks.execSync.mock.calls.filter(([cmd]) => String(cmd).includes("pgrep"));
    expect(shellPgrep).toEqual([]);
  });

  it("reports not-alive when pgrep finds no daemon", () => {
    mocks.execFileSync.mockReturnValue("");
    expect(isDaemonAlive()).toBe(false);
  });

  it("reports not-alive when pgrep itself fails", () => {
    mocks.execFileSync.mockImplementation(() => { throw new Error("pgrep missing"); });
    expect(isDaemonAlive()).toBe(false);
  });
});

describe("modelCatalog build MiniMax limits", () => {
  it("files unregistered MiniMax models under MiniMax limits only", () => {
    const catalog = {
      minimax: {
        models: {
          "brand-new-minimax": { limit: { context: 111_000, output: 11_000 } },
          "shared-model": { limit: { context: 100_000, output: 10_000 } },
        },
      },
      // Another provider publishing the same ids must not lend its numbers.
      openai: {
        models: {
          "brand-new-minimax": { limit: { context: 999_000, output: 99_000 } },
          "shared-model": { limit: { context: 888_000, output: 88_000 } },
        },
      },
    };
    const entries = [
      { provider: "minimax", model: "shared-model", contextLength: 100_000, current: { contextWindow: 100_000, maxOutput: 10_000 } },
    ];

    const { providers } = build(catalog, entries);

    expect(providers.minimax).toEqual({
      "brand-new-minimax": { contextWindow: 111_000, maxOutput: 11_000 },
    });
  });

  it("does not file MiniMax limits without finite positive values", () => {
    const catalog = {
      minimax: {
        models: {
          "no-limit-model": {},
          "zero-limit-model": { limit: { context: 0, output: -1 } },
        },
      },
    };
    const { providers } = build(catalog, []);
    expect(providers.minimax).toBeUndefined();
  });
});
