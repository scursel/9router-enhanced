import { describe, expect, it } from "vitest";
import { classifyTier } from "@/shared/utils/modelTier.js";

describe("classifyTier", () => {
  it("marks explicit :free suffix and -free suffix as free", () => {
    expect(classifyTier({ id: "x/model:free" }).tier).toBe("free");
    expect(classifyTier({ id: "muse-spark-1.2-free" }).tier).toBe("free");
  });

  it("marks provider free flags as free", () => {
    expect(classifyTier({ id: "m", free: true }).tier).toBe("free");
    expect(classifyTier({ id: "m", is_free: true }).tier).toBe("free");
  });

  it("marks zero provider prices as free", () => {
    expect(classifyTier({ id: "m", pricing: { prompt: "0", completion: "0" } }).tier).toBe("free");
    expect(classifyTier({ id: "m", pricing: { prompt: 0, completion: 0 } }).tier).toBe("free");
  });

  it("marks nonzero provider prices as paid", () => {
    const out = classifyTier({ id: "m", pricing: { prompt: "0.000001", completion: "0.000005" } });
    expect(out.tier).toBe("paid");
    expect(out.tierSource).toBe("provider-price");
  });

  it("marks per-request pricing without token prices as credits, not paid", () => {
    const out = classifyTier({ id: "img-model", pricing: { request: "0.02" } });
    expect(out.tier).toBe("credits");
  });

  it("leaves models without any price signal as unknown, never paid", () => {
    const out = classifyTier({ id: "mystery-model" });
    expect(out.tier).toBe("unknown");
    expect(out.tier).not.toBe("paid");
  });

  it("applies curated rules only for the matching provider", () => {
    expect(classifyTier({ id: "orcarouter/free" }, { providerId: "orcarouter" }).tier).toBe("free");
    expect(classifyTier({ id: "orcarouter/free" }, { providerId: "other" }).tier).toBe("unknown");
  });

  // Precedence (MODEL_SYNC_CATALOG.md): price → markers → curated → unknown.
  // models.dev overlay fills unknowns later at the /v1/models route layer.
  it("lets provider price beat :free/-free suffix and free flags", () => {
    expect(classifyTier({ id: "x:free", pricing: { prompt: 0.01, completion: 0.03 } })).toEqual({
      tier: "paid",
      tierSource: "provider-price",
    });
    expect(classifyTier({ id: "muse-spark-1.2-free", pricing: { prompt: 1, completion: 1 } }).tier).toBe("paid");
    expect(classifyTier({ id: "m", free: true, pricing: { prompt: 1, completion: 1 } }).tier).toBe("paid");
    expect(classifyTier({ id: "m", is_free: true, pricing: { prompt: 0.5, completion: 0.5 } }).tier).toBe("paid");
  });

  it("lets provider price beat curated free ids", () => {
    expect(
      classifyTier(
        { id: "orcarouter/free", pricing: { prompt: 0.01, completion: 0.02 } },
        { providerId: "orcarouter" },
      ).tier,
    ).toBe("paid");
  });

  it("treats half-zero token prices as paid, not free", () => {
    expect(classifyTier({ id: "m", pricing: { prompt: 0, completion: 0.01 } })).toEqual({
      tier: "paid",
      tierSource: "provider-price",
    });
    expect(classifyTier({ id: "m", pricing: { prompt: 0.01, completion: 0 } }).tier).toBe("paid");
  });

  it("classifies prompt:0 + per-request pricing as credits", () => {
    expect(classifyTier({ id: "img", pricing: { prompt: 0, request: "0.02" } })).toEqual({
      tier: "credits",
      tierSource: "provider-price",
    });
  });

  it("still uses markers when there is no price signal", () => {
    expect(classifyTier({ id: "x:free" }).tier).toBe("free");
    expect(classifyTier({ id: "m", free: true }).tier).toBe("free");
  });
});
