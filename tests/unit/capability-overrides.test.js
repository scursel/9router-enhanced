import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-cap-override-"));
process.env.DATA_DIR = dataDir;

const override = {
  providers: {
    "openai-compatible-chat-colab-qwen": {
      "qwen3.8-27b-obliterated-hermes": {
        contextWindow: 4096,
        maxOutput: 64000,
        tools: false,
        reasoning: false,
        thinkingFormat: null,
      },
      "qwen3.8-27b-obliterated": {
        contextWindow: 131072,
        maxOutput: 2048,
        tools: false,
        reasoning: false,
      },
    },
  },
};
fs.writeFileSync(path.join(dataDir, "capability-overrides.json"), JSON.stringify(override));

const { getCapabilitiesForModel, setCatalogSource } = await import("../../open-sse/providers/capabilities.js");
const { getCatalogLimits, installCatalogSource } = await import("../../open-sse/providers/catalogOverride.js");

describe("local capability overrides", () => {
  afterAll(() => {
    setCatalogSource(null);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("clamps an unmeasured maxOutput to the measured context", () => {
    const limits = getCatalogLimits("openai-compatible-chat-colab-qwen", "qwen3.8-27b-obliterated-hermes");
    expect(limits).toMatchObject({ contextWindow: 4096, maxOutput: 4096, tools: false, reasoning: false });
  });

  it("turns tools and reasoning off only for the overlaid model", async () => {
    await installCatalogSource();
    const hermes = getCapabilitiesForModel("openai-compatible-chat-colab-qwen", "qwen3.8-27b-obliterated-hermes");
    expect(hermes.tools).toBe(false);
    expect(hermes.reasoning).toBe(false);
    expect(hermes.thinkingFormat).toBe(null);
    expect(hermes.contextWindow).toBe(4096);
    expect(hermes.maxOutput).toBe(4096);

    const untouched = getCapabilitiesForModel("openai-compatible-chat-colab-qwen", "some-other-model");
    expect(untouched.tools).toBe(true);
    expect(untouched.contextWindow).not.toBe(4096);
  });
});
