// The local Meta Model API provider is `muse`, while models.dev files the same
// models (muse-ember-1.1, muse-spark-*, …) under the upstream `meta` provider.
// Without the alias the daily catalog sync had no limits or modalities for any
// Muse model, so muse-ember-1.1 kept the 200k DEFAULT floor and a combo using it
// published 200k even when its other members advertised 1M.

import { describe, expect, it } from "vitest";

import { getCapabilitiesForModel, hasKnownContextLimits, setCatalogSource } from "../../open-sse/providers/capabilities.js";
import { PROVIDER_ALIASES, build } from "../../src/lib/modelCatalog/sync.js";

const upstream = {
  meta: {
    models: {
      "muse-ember-1.1": {
        modalities: { input: ["text", "image", "pdf", "audio", "video"] },
        limit: { context: 1048576, output: 524288 },
      },
    },
  },
};

describe("models.dev sync reaches the Muse provider", () => {
  it("maps the local muse id onto the upstream meta id", () => {
    expect(PROVIDER_ALIASES.muse).toBe("meta");
  });

  it("records the meta limits and modalities under the local muse id", () => {
    const entries = [
      {
        provider: "muse",
        model: "muse-ember-1.1",
        current: { contextWindow: 200000, maxOutput: 64000 },
      },
    ];
    const catalog = build(upstream, entries);

    expect(catalog.providers.muse).toEqual({
      "muse-ember-1.1": { contextWindow: 1048576, maxOutput: 524288 },
    });
    expect(catalog.models["muse:muse-ember-1.1"]).toEqual({
      vision: true,
      pdf: true,
      audioInput: true,
      videoInput: true,
    });
  });

  it("resolves Muse Ember 1.1 as a known 1M model from the synced catalog", () => {
    setCatalogSource({
      getModalities: (provider, model) => (provider === "muse" && model === "muse-ember-1.1"
        ? { vision: true, pdf: true, audioInput: true, videoInput: true }
        : null),
      getLimits: (provider, model) => (provider === "muse" && model === "muse-ember-1.1"
        ? { contextWindow: 1048576, maxOutput: 524288 }
        : null),
    });
    try {
      const caps = getCapabilitiesForModel("muse", "muse-ember-1.1");
      expect(caps.contextWindow).toBe(1048576);
      expect(caps.maxOutput).toBe(524288);
      expect(caps.vision).toBe(true);
      expect(hasKnownContextLimits("muse", "muse-ember-1.1")).toBe(true);
    } finally {
      setCatalogSource(null);
    }
  });
});
