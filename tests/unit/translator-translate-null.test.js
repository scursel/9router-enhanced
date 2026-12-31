// Translator debug route: a null translator result (upstream prepareTools
// rejects conflicting namespace tool types) must answer 4xx, not crash
// dereferencing result._toolNameMap.
import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/sse/services/model.js", () => ({
  getModelInfo: async () => ({ provider: "codex", model: "gpt-5" }),
}));
vi.mock("../../src/lib/localDb.js", () => ({
  getProviderConnections: async () => [],
}));
vi.mock("@/dashboardGuard", () => ({ requireDashboardApiAccess: async () => null }));

const { POST } = await import("../../src/app/api/translator/translate/route.js");

function fakeRequest(payload) {
  return { json: async () => payload };
}

describe("POST /api/translator/translate null result", () => {
  it("step 2 returns 400 when the translator returns null", async () => {
    const res = await POST(fakeRequest({
      step: 2,
      body: {
        model: "gpt-5",
        stream: false,
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
        ],
        tools: [
          {
            type: "namespace",
            name: "ns",
            tools: [
              { type: "function", name: "f", parameters: { type: "object" } },
              { type: "custom", name: "f" },
            ],
          },
        ],
      },
    }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    const data = await res.json();
    expect(data.success).toBe(false);
  });
});
