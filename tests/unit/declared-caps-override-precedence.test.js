// v0.5.131 merge invariants.
//
// Two declarators can now describe the same custom model:
//   • the DB (kv scope `customModels`) — what the user ticked in "Add custom
//     model". Positive booleans only, indexed by provider-node id AND by the
//     node's user-defined prefix (customCapsOverride.js).
//   • the operator overlay (`capability-overrides.json`) — the fork's measured
//     switches, read through the catalog source (catalogOverride.js). Its
//     explicit tools/reasoning/thinkingFormat keys are the only way a default
//     turns OFF.
// The merge keeps both, with the operator winning on the provider it names: an
// explicit `false` must not be flipped back on by a DB checkbox. Provenance
// (which limits came from real data) must survive the new layer too.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const NODE = "openai-compatible-chat-00000000-0000-0000-0000-00000000000a";
const PREFIX = "precedence-box";
const MODEL = "qwen4-35b-a3b-ud-q4_k_xl";

const db = vi.hoisted(() => ({
  getCustomModels: vi.fn(async () => []),
  getProviderNodes: vi.fn(async () => []),
  getProviderConnections: vi.fn(async () => []),
  getCombos: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

vi.mock("@/lib/db/index.js", () => db);
vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: vi.fn(async () => ({})) }));

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let caps;
let declared;
let catalog;
let selectable;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-declared-precedence-"));
  process.env.DATA_DIR = tempDir;
  // The operator overlay the catalog source reads: one explicit false per key.
  // Keyed by the provider id, exactly like the measured-limits file.
  fs.writeFileSync(
    path.join(tempDir, "capability-overrides.json"),
    JSON.stringify({
      providers: {
        [NODE]: { [MODEL]: { reasoning: false, tools: false } },
      },
    }),
  );
  vi.resetModules();
  caps = await import("../../open-sse/providers/capabilities.js");
  declared = await import("../../open-sse/providers/customCapsOverride.js");
  catalog = await import("../../open-sse/providers/catalogOverride.js");
  selectable = await import("../../src/shared/utils/selectableModels.js");

  db.getProviderNodes.mockResolvedValue([{ id: NODE, type: "openai-compatible", prefix: PREFIX }]);
  db.getCustomModels.mockResolvedValue([
    { providerAlias: NODE, id: MODEL, type: "llm", name: MODEL, caps: { vision: true, reasoning: true } },
  ]);
  await declared.installCustomCapsSource();
  await catalog.installCatalogSource();
});

afterAll(() => {
  caps.setCustomCapsSource(null);
  caps.setCatalogSource(null);
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("declared caps vs the operator overlay", () => {
  it("reads the same declaration through the node id and through its prefix", () => {
    expect(declared.getDeclaredCaps(NODE, MODEL)).toEqual({ vision: true, reasoning: true });
    expect(declared.getDeclaredCaps(PREFIX, MODEL)).toEqual({ vision: true, reasoning: true });
  });

  it("keeps the operator's explicit false when the DB declares the same key true", () => {
    // Both land, and the overlay's false wins over the declared true.
    expect(caps.getCapabilitiesForModel(NODE, MODEL)).toMatchObject({
      vision: true,
      reasoning: false,
      tools: false,
    });
    // The overlay names the provider id only, so the prefix spelling keeps the
    // declared caps and the table default for the keys it does not cover.
    expect(caps.getCapabilitiesForModel(PREFIX, MODEL)).toMatchObject({
      vision: true,
      reasoning: true,
    });
  });

  it("does not let the declared caps invent limits or kill provenance", () => {
    const lookup = caps.lookupModelCapabilities(NODE, MODEL);
    // The pattern table knows this id; the declared caps add no limits.
    expect(lookup.contextLimitsKnown).toBe(true);
    expect(lookup.caps.contextWindow).toBeGreaterThan(0);
    expect(caps.hasKnownContextLimits(NODE, MODEL)).toBe(true);
  });

  it("leaves another model on the same node declared-caps-free", () => {
    expect(declared.getDeclaredCaps(NODE, "my-local-model")).toBeNull();
    expect(caps.getCapabilitiesForModel(NODE, "my-local-model").vision).toBe(false);
  });
});

describe("duplicate model ids across kinds", () => {
  const PROVIDER = "ollama-local";
  const customModels = [
    { providerAlias: PROVIDER, id: "custom", type: "llm", name: "Custom Chat" },
    { providerAlias: PROVIDER, id: "custom", type: "image", name: "Custom Image" },
    { providerAlias: PROVIDER, id: "custom", type: "systemone", name: "Custom System One" },
  ];

  it("filters by kind before deduping in the shared picker helper", () => {
    const build = (kindFilter) =>
      selectable.buildStandardProviderModels({
        alias: PROVIDER,
        hardcodedModels: [],
        customModels,
        modelAliases: {},
        kindFilter,
      });

    // Each typed view must keep its own registration, not the LLM one that
    // happens to share the id.
    expect(build("image")).toEqual([
      { id: "custom", name: "Custom Image", value: `${PROVIDER}/custom`, kind: "image", isCustom: true },
    ]);
    expect(build("systemone")).toEqual([
      { id: "custom", name: "Custom System One", value: `${PROVIDER}/custom`, kind: "systemone", isCustom: true },
    ]);
    // The chat view keeps the LLM registration only, and shows it once.
    expect(build(null)).toEqual([
      { id: "custom", name: "Custom Chat", value: `${PROVIDER}/custom`, kind: "llm", isCustom: true },
    ]);
  });

  it("agrees with the grouped view used by the CLI-tool cards", () => {
    const groups = selectable.buildModelGroups({
      connections: [{ provider: PROVIDER, isActive: true }],
      allConnections: [{ provider: PROVIDER, isActive: true }],
      customModels,
      modelAliases: {},
      disabledModels: {},
      liveModels: {},
      kindFilter: "systemone",
    });
    const models = groups[PROVIDER]?.models || [];
    // The registry's own systemone rows stay; the custom registration is the
    // one that carries isCustom, and it appears exactly once.
    expect(models).toContainEqual({
      id: "custom", name: "Custom System One", value: `${PROVIDER}/custom`, kind: "systemone", isCustom: true,
    });
    expect(models.filter((m) => m.id === "custom")).toHaveLength(1);
  });
});
