// The local Meta Model API provider is `muse`, while models.dev files the same
// models (muse-ember-1.1, muse-spark-*, …) under the upstream `meta` provider.
// Without the alias the daily catalog sync filed nothing under `muse`: no Muse
// model had the feed's limits or modalities, so a model with no hand-written
// entry was advertised at the 200k/64k DEFAULT floor without vision, and the
// "Detect" button stored that 200k guess as a provider fact in modelMeta.
//
// What the alias does NOT do: a member whose context is unknown does not lower
// a combo's published window (aggregateComboCapabilities takes the minimum over
// the members with a known context). A combo pinned at 200k is held down by a
// recorded modelMeta fact, which has to be cleared by "Detect" or by hand.
//
// Muse Ember 1.1 also has a hand-written PROVIDER_CAPABILITIES entry (reasoning
// and the 1M window from the first start — the feed carries limits alone, never
// the reasoning flag), so the catalog path below is exercised with a Muse model
// that has no table entry of its own.

import { describe, expect, it } from "vitest";

import { getCapabilitiesForModel, hasKnownContextLimits, setCatalogSource } from "../../open-sse/providers/capabilities.js";
import { PROVIDER_ALIASES, build } from "../../src/lib/modelCatalog/sync.js";

const FLOOR = { contextWindow: 200000, maxOutput: 64000 };

const upstream = {
  meta: {
    models: {
      "muse-ember-1.1": {
        modalities: { input: ["text", "image", "pdf", "audio", "video"] },
        limit: { context: 1048576, output: 524288 },
        reasoning: true,
      },
      "muse-future-model": {
        modalities: { input: ["text", "image"] },
        limit: { context: 1048576, output: 131072 },
        reasoning: true,
      },
    },
  },
};

// The registry snapshot hands build() the DEFAULT floor as the current limits
// for a model with no table entry, as it did for every Muse model before the
// muse-ember-1.1 entry.
const uncatalogued = (model) => [{ provider: "muse", model, current: FLOOR }];

// The same reader shape catalogOverride.js installs, fed by a real build().
function readerFor(catalog) {
  return {
    getModalities: (provider, model) => catalog.models[`${provider}:${model}`] || null,
    getLimits: (provider, model) => catalog.providers[provider]?.[model] || null,
  };
}

describe("models.dev sync reaches the Muse provider", () => {
  it("maps the local muse id onto the upstream meta id", () => {
    expect(PROVIDER_ALIASES.muse).toBe("meta");
  });

  it("records the meta limits and modalities under the local muse id", () => {
    const catalog = build(upstream, uncatalogued("muse-ember-1.1"));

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

  it("resolves an uncatalogued Muse model from the built catalog, except reasoning", () => {
    // The feed's `reasoning` flag is not carried into the catalog (models.dev
    // rows carry limits alone), so reasoning has to come from a table entry or
    // the local capability overlay. Everything else comes from the alias.
    setCatalogSource(readerFor(build(upstream, uncatalogued("muse-future-model"))));
    try {
      const caps = getCapabilitiesForModel("muse", "muse-future-model");
      expect(caps.contextWindow).toBe(1048576);
      expect(caps.maxOutput).toBe(131072);
      expect(caps.vision).toBe(true);
      expect(caps.pdf).toBe(false);
      expect(caps.reasoning).toBe(false);
      expect(hasKnownContextLimits("muse", "muse-future-model")).toBe(true);
    } finally {
      setCatalogSource(null);
    }
  });

  it("advertises Muse Ember 1.1 with reasoning and vision before any catalog sync", () => {
    setCatalogSource(null);
    const caps = getCapabilitiesForModel("muse", "muse-ember-1.1");
    expect(caps.contextWindow).toBe(1048576);
    expect(caps.maxOutput).toBe(524288);
    expect(caps.reasoning).toBe(true);
    expect(caps.vision).toBe(true);
    expect(caps.pdf).toBe(true);
    expect(caps.audioInput).toBe(true);
    expect(caps.videoInput).toBe(true);
    expect(hasKnownContextLimits("muse", "muse-ember-1.1")).toBe(true);
  });

  it("inherits upstream Ember limits on resellers, but scopes native audio to muse", () => {
    setCatalogSource(null);
    const reseller = getCapabilitiesForModel("tokenharbor", "muse-ember-1.1");
    expect(reseller.contextWindow).toBe(1048576);
    expect(reseller.maxOutput).toBe(524288);
    expect(reseller.reasoning).toBe(true);
    expect(reseller.audioInput).toBe(false);
  });
});
