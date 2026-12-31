import { describe, expect, it } from "vitest";
import { getModelTargetFormat, getModelSupportedFormats } from "open-sse/config/providerModels.js";
import { OpenCodeExecutor } from "open-sse/executors/opencode.js";

describe("Muse Ember on the two OpenCode lanes", () => {
  it("the free lane routes Muse Ember through Responses", () => {
    expect(getModelTargetFormat("oc", "muse-ember-1.1-free")).toBe("openai-responses");
    expect(getModelSupportedFormats("oc", "muse-ember-1.1-free")).toBeNull();
    expect(getModelSupportedFormats("oc", "muse-ember-2-free")).toEqual(["openai-responses"]);
    const url = new OpenCodeExecutor().buildUrl("muse-ember-1.1-free", true);
    expect(url).toMatch(/\/responses$/);
  });

  it("Go keeps upstream's Responses lane, and Muse Spark is unchanged", () => {
    expect(getModelTargetFormat("opencode-go", "muse-ember-1.1")).toBe("openai-responses");
    expect(getModelTargetFormat("oc", "muse-spark-1.3-contributor-free")).toBe("openai-responses");
  });
});
