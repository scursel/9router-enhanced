import { describe, expect, it } from "vitest";
import { aggregateComboCapabilities } from "../../open-sse/providers/capabilities.js";

describe("aggregateComboCapabilities — null / empty", () => {
  it("returns null for null", () => {
    expect(aggregateComboCapabilities(null)).toBeNull();
  });

  it("returns null for empty array", () => {
    expect(aggregateComboCapabilities([])).toBeNull();
  });
});

describe("aggregateComboCapabilities — single model passthrough", () => {
  it("single model returns its own capabilities", () => {
    const caps = aggregateComboCapabilities(["opencode-go/mimo-v2.5"]);
    expect(caps.vision).toBe(true);
    expect(caps.reasoning).toBe(true);
    expect(caps.thinkingFormat).toBe("deepseek");
    expect(caps.thinkingCanDisable).toBe(false);
    expect(caps.contextWindow).toBe(1048576);
    expect(caps.maxOutput).toBe(131072);
  });
});

describe("aggregateComboCapabilities — union fields (vision, audioInput, search)", () => {
  it("vision is true if any backend has it", () => {
    // deepseek-v4-pro: no vision; mimo-v2.5: vision
    const caps = aggregateComboCapabilities([
      "opencode-go/deepseek-v4-pro",
      "opencode-go/mimo-v2.5",
    ]);
    expect(caps.vision).toBe(true);
  });

  it("vision is false if no backend has it", () => {
    const caps = aggregateComboCapabilities([
      "opencode-go/deepseek-v4-pro",
      "opencode-go/deepseek-v4-flash",
    ]);
    expect(caps.vision).toBe(false);
  });

  it("audioInput is true if any backend has it", () => {
    // mimo-omni has audioInput; mimo-v2.5 does not
    const caps = aggregateComboCapabilities([
      "opencode-go/mimo-v2.5",
      "opencode-go/mimo-omni-test",
    ]);
    expect(caps.audioInput).toBe(true);
  });

  it("search is true if any backend has it", () => {
    // gpt-5: search; mimo-v2.5: no search
    const caps = aggregateComboCapabilities([
      "openai/gpt-5",
      "opencode-go/mimo-v2.5",
    ]);
    expect(caps.search).toBe(true);
  });
});

describe("aggregateComboCapabilities — intersection: tools", () => {
  it("tools is false if any backend lacks it", () => {
    // gpt-image-1: tools:false; gpt-5: tools:true
    const caps = aggregateComboCapabilities([
      "openai/gpt-5",
      "openai/gpt-image-1",
    ]);
    expect(caps.tools).toBe(false);
  });

  it("tools is true when all backends support it", () => {
    const caps = aggregateComboCapabilities([
      "opencode-go/mimo-v2.5",
      "opencode-go/kimi-k2.5",
    ]);
    expect(caps.tools).toBe(true);
  });
});

describe("aggregateComboCapabilities — primary model drives reasoning fields", () => {
  it("thinkingFormat comes from the first model", () => {
    // primary: mimo-v2.5 (deepseek); secondary: kimi-k2.5 (kimi)
    const caps = aggregateComboCapabilities([
      "opencode-go/mimo-v2.5",
      "opencode-go/kimi-k2.5",
    ]);
    expect(caps.thinkingFormat).toBe("deepseek");
    expect(caps.reasoning).toBe(true);
  });

  it("flipping order changes thinkingFormat to the new primary", () => {
    const caps = aggregateComboCapabilities([
      "opencode-go/kimi-k2.5",
      "opencode-go/mimo-v2.5",
    ]);
    expect(caps.thinkingFormat).toBe("kimi");
  });
});

describe("aggregateComboCapabilities — context/output limits", () => {
  it("contextWindow is the minimum across all models", () => {
    // mimo-v2.5: 1048576; kimi-k2.5 (*kimi*k2* pattern): 262144
    const caps = aggregateComboCapabilities([
      "opencode-go/mimo-v2.5",
      "opencode-go/kimi-k2.5",
    ]);
    expect(caps.contextWindow).toBe(262144);
  });

  it("maxOutput defaults to the minimum across known members (conservative / dynamic strategies)", () => {
    // mimo-v2.5: 131072; kimi-k2.5 (*kimi*k2* pattern): 262144.
    const caps = aggregateComboCapabilities([
      "opencode-go/mimo-v2.5",
      "opencode-go/kimi-k2.5",
    ]);
    expect(caps.maxOutput).toBe(131072);
  });

  it("outputPolicy primary uses the first seat; reversed order proves it is not MAX", () => {
    const resolveMember = (m) => {
      const i = m.indexOf("/");
      return { provider: m.slice(0, i), model: m.slice(i + 1) };
    };
    const forward = aggregateComboCapabilities(
      ["opencode-go/mimo-v2.5", "opencode-go/kimi-k2.5"],
      null,
      null,
      { resolveMember, outputPolicy: "primary" },
    );
    const reversed = aggregateComboCapabilities(
      ["opencode-go/kimi-k2.5", "opencode-go/mimo-v2.5"],
      null,
      null,
      { resolveMember, outputPolicy: "primary" },
    );
    expect(forward.maxOutput).toBe(131072);
    expect(reversed.maxOutput).toBe(262144);
  });

  it("an uncatalogued member does not drag limits down to the 200k default", () => {
    const caps = aggregateComboCapabilities(["claude/claude-sonnet-5", "custom/some-unknown-model-zz"]);
    expect(caps.contextWindow).toBe(1000000);
    expect(caps.maxOutput).toBe(128000);
  });

  it("falls back to the default floor when no member has known limits", () => {
    const caps = aggregateComboCapabilities(["custom/unknown-a-zz", "custom/unknown-b-zz"]);
    expect(caps.contextWindow).toBe(200000);
  });
});

describe("aggregateComboCapabilities — nested combo resolution via comboLookup", () => {
  it("resolves nested combo and unions vision from its members", () => {
    const lookup = { "inner-combo": ["opencode-go/deepseek-v4-pro", "opencode-go/mimo-v2.5"] };
    const caps = aggregateComboCapabilities(["inner-combo"], lookup);
    expect(caps.reasoning).toBe(true);
    expect(caps.vision).toBe(true); // mimo brings vision through the lookup
  });

  it("outer combo gets vision via nested combo containing mimo", () => {
    const lookup = { "deepseek-v4-pro-fusion": ["opencode-go/deepseek-v4-pro", "opencode-go/mimo-v2.5"] };
    const caps = aggregateComboCapabilities(["deepseek-v4-pro-fusion", "openai/gpt-5"], lookup);
    expect(caps.vision).toBe(true);
    expect(caps.reasoning).toBe(true);
  });

  it("contextWindow is min across all resolved leaves", () => {
    // deepseek-v4-pro (*deepseek-v4*): 1000000; mimo-v2.5: 1048576 → min = 1000000
    const lookup = { "inner": ["opencode-go/deepseek-v4-pro"] };
    const caps = aggregateComboCapabilities(["inner", "opencode-go/mimo-v2.5"], lookup);
    expect(caps.contextWindow).toBe(1000000);
  });

  it("handles cycles without throwing", () => {
    const lookup = { "a": ["b"], "b": ["a"] };
    expect(() => aggregateComboCapabilities(["a"], lookup)).not.toThrow();
  });

  it("without comboLookup bare combo name falls through to pattern match", () => {
    // *deepseek-v4* pattern: reasoning true, vision false
    const caps = aggregateComboCapabilities(["deepseek-v4-pro-fusion"]);
    expect(caps.reasoning).toBe(true);
    expect(caps.vision).toBe(false);
  });
});

describe("aggregateComboCapabilities — reasoning", () => {
  it("reasoning is advertised when any member reasons (params are stripped per member)", () => {
    const caps = aggregateComboCapabilities(["openai/gpt-4o-mini", "claude/claude-sonnet-5"]);
    expect(caps.reasoning).toBe(true);
    expect(caps.thinkingFormat).toBe("claude-adaptive"); // first REASONING member
  });

  it("thinkingCanDisable is false if any reasoning member cannot disable", () => {
    const caps = aggregateComboCapabilities(["claude/claude-sonnet-5", "claude/claude-fable-5-1"]);
    expect(caps.thinkingCanDisable).toBe(false);
  });

  it("no reasoning member → reasoning false and neutral thinking fields", () => {
    const caps = aggregateComboCapabilities(["openai/gpt-4o-mini"]);
    expect(caps.reasoning).toBe(false);
    expect(caps.thinkingFormat).toBeNull();
  });
});

describe("aggregateComboCapabilities — member resolution", () => {
  it("uses resolveMember to map connection prefixes and aliases", () => {
    const resolveMember = (m) => (m === "fast" ? { provider: "claude", model: "claude-sonnet-5" }
      : m.startsWith("myprefix/") ? { provider: "openai", model: m.slice(9) } : null);
    const caps = aggregateComboCapabilities(["fast", "myprefix/gpt-4o-mini", "bare-provider"], null, null, { resolveMember });
    expect(caps.reasoning).toBe(true);
    expect(caps.contextWindow).toBe(128000);
  });

  it("returns null when no member resolves", () => {
    expect(aggregateComboCapabilities(["x"], null, null, { resolveMember: () => null })).toBeNull();
  });

  it("limitsKnown is not part of the public shape", () => {
    const caps = aggregateComboCapabilities(["claude/claude-sonnet-5"]);
    expect(Object.keys(caps)).not.toContain("limitsKnown");
  });
});
