import { describe, it, expect, vi, beforeEach } from "vitest";

const fetchMock = vi.hoisted(() => ({ proxyAwareFetch: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => fetchMock);

const { getMistralUsage } = await import("../../open-sse/services/usage/mistral.js");
const { isUsageEligible } = await import("../../src/lib/usageEligibility.js");
const {
  parseQuotaData,
  getRemainingPercentage,
  formatQuotaUsage,
} = await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js");

const SAMPLE_SUBSCRIPTION = {
  plan_name: "EDU",
  payg_enabled: false,
  vibe_payg_enabled: false,
  enterprise: false,
};

const SAMPLE_BUDGET = {
  vibe_budget: {
    usage_percentage: 0,
    initial_budget: 150,
    currency: "USD",
    reset_at: "2027-01-01T00:00:00Z",
    payg_enabled: false,
  },
  api_budget: {
    usage_percentage: 0.2861601066666667,
    initial_budget: 15,
    currency: "USD",
    reset_at: "2027-01-01T00:00:00Z",
    payg_enabled: false,
  },
  usage_percentage: 0.2861601066666667,
  initial_budget: 15,
  currency: "USD",
  reset_at: "2027-01-01T00:00:00Z",
};

function mockByUrl(map) {
  fetchMock.proxyAwareFetch.mockImplementation(async (url) => {
    const entry = map[url];
    if (!entry) return { ok: false, status: 404, json: async () => ({}) };
    if (entry.throw) throw entry.throw;
    return {
      ok: entry.status >= 200 && entry.status < 300,
      status: entry.status,
      json: async () => entry.body,
    };
  });
}

describe("Mistral usage fetcher & dashboard rendering", () => {
  beforeEach(() => vi.clearAllMocks());

  it("marks mistral apikey connections as usage-eligible", () => {
    expect(isUsageEligible({ provider: "mistral", authType: "apikey" })).toBe(true);
    expect(isUsageEligible({ provider: "mistral", authType: "oauth" })).toBe(true);
  });

  it("returns only Vibe meter for CHAT keys and formats cleanly in ProviderLimits", async () => {
    mockByUrl({
      "https://api.mistral.ai/v1/billing/subscription": { status: 200, body: SAMPLE_SUBSCRIPTION },
      "https://api.mistral.ai/v1/billing/budget": { status: 200, body: SAMPLE_BUDGET },
      "https://console.mistral.ai/api/vibe/whoami": {
        status: 200,
        body: { plan_type: "CHAT", plan_name: "EDU" },
      },
    });

    const res = await getMistralUsage("fake-key");
    expect(res.plan).toBe("Vibe · EDU");
    expect(Object.keys(res.quotas)).toEqual(["Vibe (USD)"]);
    expect(res.quotas["Vibe (USD)"]).toEqual({
      used: 0,
      total: 150,
      remainingPercentage: 100,
      resetAt: "2027-01-01T00:00:00.000Z",
      unlimited: false,
    });
    expect(res.quotas["Vibe (USD)"].remaining).toBeUndefined();

    const rows = parseQuotaData("mistral", res);
    expect(rows).toHaveLength(1);
    expect(getRemainingPercentage(rows[0])).toBe(100);
    expect(formatQuotaUsage(rows[0])).toMatch(/0,00.*150,00/);
  });

  it("returns only Studio/API meter for API keys", async () => {
    mockByUrl({
      "https://api.mistral.ai/v1/billing/subscription": { status: 200, body: SAMPLE_SUBSCRIPTION },
      "https://api.mistral.ai/v1/billing/budget": { status: 200, body: SAMPLE_BUDGET },
      "https://console.mistral.ai/api/vibe/whoami": {
        status: 200,
        body: { plan_type: "API", plan_name: "FREE" },
      },
    });

    const res = await getMistralUsage("fake-key");
    expect(res.plan).toBe("Studio/API · EDU");
    expect(Object.keys(res.quotas)).toEqual(["Studio/API (USD)"]);
    expect(res.quotas["Studio/API (USD)"]).toMatchObject({
      used: 0.04,
      total: 15,
      remainingPercentage: 99.71,
      resetAt: "2027-01-01T00:00:00.000Z",
      unlimited: false,
    });
  });

  it("shows both meters when whoami is unavailable", async () => {
    mockByUrl({
      "https://api.mistral.ai/v1/billing/subscription": { status: 200, body: SAMPLE_SUBSCRIPTION },
      "https://api.mistral.ai/v1/billing/budget": { status: 200, body: SAMPLE_BUDGET },
      "https://console.mistral.ai/api/vibe/whoami": { status: 503, body: {} },
    });

    const res = await getMistralUsage("fake-key");
    expect(res.plan).toBe("EDU");
    expect(Object.keys(res.quotas)).toEqual(["Vibe (USD)", "Studio/API (USD)"]);
  });

  it("falls back to top-level budget fields when nested meters are absent", async () => {
    mockByUrl({
      "https://api.mistral.ai/v1/billing/subscription": { status: 200, body: { plan_name: "INDIVIDUAL" } },
      "https://api.mistral.ai/v1/billing/budget": {
        status: 200,
        body: { usage_percentage: 25, initial_budget: 20, currency: "eur", reset_at: "2027-02-01T00:00:00Z" },
      },
      "https://console.mistral.ai/api/vibe/whoami": { status: 404, body: {} },
    });

    const res = await getMistralUsage("fake-key");
    expect(res.plan).toBe("Pro");
    expect(res.quotas["Studio/API (EUR)"]).toEqual({
      used: 5,
      total: 20,
      remainingPercentage: 75,
      resetAt: "2027-02-01T00:00:00.000Z",
      unlimited: false,
    });
  });

  it("handles missing keys, auth failures, and API errors cleanly", async () => {
    expect(await getMistralUsage("")).toEqual({
      message: "Mistral API key not available. Add a key to view usage.",
    });

    mockByUrl({
      "https://api.mistral.ai/v1/billing/subscription": { status: 401, body: {} },
      "https://api.mistral.ai/v1/billing/budget": { status: 401, body: {} },
      "https://console.mistral.ai/api/vibe/whoami": { status: 401, body: {} },
    });
    expect(await getMistralUsage("bad-key")).toEqual({
      message: "Mistral authentication failed. Check the API key.",
    });

    mockByUrl({
      "https://api.mistral.ai/v1/billing/subscription": { status: 500, body: {} },
      "https://api.mistral.ai/v1/billing/budget": { status: 500, body: {} },
      "https://console.mistral.ai/api/vibe/whoami": { status: 500, body: {} },
    });
    expect(await getMistralUsage("fake-key")).toEqual({
      message: "Mistral billing API error (HTTP 500).",
    });
  });
});
