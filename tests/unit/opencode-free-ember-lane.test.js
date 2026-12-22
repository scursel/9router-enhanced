import { describe, expect, it } from "vitest";
import { getModelTargetFormat, getModelSupportedFormats } from "open-sse/config/providerModels.js";

describe("Muse Ember on the two OpenCode lanes", () => {
  it("the free lane stays on Chat Completions", () => {
    expect(getModelTargetFormat("oc", "muse-ember-1.1-free")).toBeNull();
    expect(getModelSupportedFormats("oc", "muse-ember-1.1-free")).toEqual(["openai"]);
  });

  it("Go keeps upstream's Responses lane, and Muse Spark is unchanged", () => {
    expect(getModelTargetFormat("opencode-go", "muse-ember-1.1")).toBe("openai-responses");
    expect(getModelTargetFormat("oc", "muse-spark-1.3-contributor-free")).toBe("openai-responses");
  });
});
