import { describe, expect, it } from "vitest";
import "../translator/registerAll.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

// docs.subq.ai/using-the-api/models declares low/high/max as the canonical
// efforts for subq-savant-1.4; medium/xhigh are documented compatibility
// aliases that run as high/max upstream. The capabilities entry advertises the
// canonical set, so alias efforts clamp into it — a client sending "medium"
// reaches the wire as the canonical effort the catalog announced.
describe("SubQ Savant thinking-effort clamp", () => {
  it("advertises the documented catalog", () => {
    const caps = getCapabilitiesForModel("SUBQ", "subq-savant-1.4");
    expect(caps.thinkingLevels).toEqual(["low", "high", "max"]);
    expect(caps.contextWindow).toBe(4000000);
  });

  it("clamps out-of-catalog efforts into the advertised set", () => {
    const cases = { medium: "high", xhigh: "max", ultra: "max", minimal: "low", none: "low" };
    for (const [asked, expected] of Object.entries(cases)) {
      const body = { reasoning_effort: asked };
      applyThinking(FORMATS.OPENAI, "subq-savant-1.4", body, "SUBQ");
      expect(body.reasoning_effort).toBe(expected);
    }
  });

  it("passes documented efforts through untouched", () => {
    for (const level of ["low", "high", "max"]) {
      const body = { reasoning_effort: level };
      applyThinking(FORMATS.OPENAI, "subq-savant-1.4", body, "SUBQ");
      expect(body.reasoning_effort).toBe(level);
    }
  });
});

describe("openai-compatible-* Responses wire thinking shape and strict clamp", () => {
  const clampCases = { medium: "high", xhigh: "max", ultra: "max", minimal: "low", none: "low" };

  it.each([
    "openai-compatible-responses-subq",
    "openai-compatible-chat-subq",
  ])("%s with FORMATS.OPENAI_RESPONSES emits nested reasoning:{effort,summary} and clamps SubQ efforts", (provider) => {
    for (const [asked, expected] of Object.entries(clampCases)) {
      const fromChat = { input: [], reasoning_effort: asked };
      applyThinking(FORMATS.OPENAI_RESPONSES, "subq-savant-1.4", fromChat, provider);
      expect(fromChat.reasoning).toEqual({ effort: expected, summary: "auto" });
      expect(fromChat.reasoning_effort).toBeUndefined();

      const fromResponses = { input: [], reasoning: { effort: asked } };
      applyThinking(FORMATS.OPENAI_RESPONSES, "subq-savant-1.4", fromResponses, provider);
      expect(fromResponses.reasoning).toEqual({ effort: expected, summary: "auto" });
      expect(fromResponses.reasoning_effort).toBeUndefined();
    }

    for (const level of ["low", "high", "max"]) {
      const body = { input: [], reasoning: { effort: level } };
      applyThinking(FORMATS.OPENAI_RESPONSES, "subq-savant-1.4", body, provider);
      expect(body.reasoning).toEqual({ effort: level, summary: "auto" });
      expect(body.reasoning_effort).toBeUndefined();
    }
  });

  it("emits nested reasoning:{effort,summary} for gpt-6.1-sol over openai-compatible-* Responses", () => {
    const body = { input: [], reasoning: { effort: "max" } };
    applyThinking(FORMATS.OPENAI_RESPONSES, "gpt-6.1-sol", body, "openai-compatible-responses-test");
    expect(body.reasoning).toEqual({ effort: "max", summary: "auto" });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("emits nested reasoning (not Chat thinking/reasoning_effort) for deepseek-v4.1-flash over openai-compatible-* Responses", () => {
    const body = { input: [], reasoning: { effort: "high" } };
    applyThinking(FORMATS.OPENAI_RESPONSES, "deepseek-v4.1-flash", body, "openai-compatible-responses-test");
    expect(body.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.thinking).toBeUndefined();
  });

  it("emits reasoning:{effort:'none'} (does not omit) for gpt-5 with effort none over openai-compatible-* Responses", () => {
    const body = { input: [], reasoning: { effort: "none" } };
    applyThinking(FORMATS.OPENAI_RESPONSES, "gpt-5", body, "openai-compatible-responses-test");
    expect(body.reasoning).toEqual({ effort: "none" });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it.each(["detailed", "concise", "none"])(
    "preserves client reasoning.summary=%s and extra subfields across stripAll",
    (summary) => {
      const body = {
        input: [],
        reasoning: { effort: "high", summary, generate_summary: "detailed" },
      };
      applyThinking(FORMATS.OPENAI_RESPONSES, "gpt-5", body, "openai-compatible-responses-test");
      expect(body.reasoning).toEqual({
        effort: "high",
        summary,
        generate_summary: "detailed",
      });
      expect(body.reasoning_effort).toBeUndefined();
    }
  );

  it("preserves explicit summary:'none' even when subq-savant-1.4 clamps effort:'none' to 'low'", () => {
    const body = { input: [], reasoning: { effort: "none", summary: "none" } };
    applyThinking(FORMATS.OPENAI_RESPONSES, "subq-savant-1.4", body, "openai-compatible-responses-subq");
    expect(body.reasoning).toEqual({ effort: "low", summary: "none" });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("keeps top-level reasoning_effort for Chat target FORMATS.OPENAI on openai-compatible-*", () => {
    const body = { messages: [], reasoning_effort: "medium" };
    applyThinking(FORMATS.OPENAI, "subq-savant-1.4", body, "openai-compatible-chat-subq");
    expect(body.reasoning_effort).toBe("high");
    expect(body.reasoning).toBeUndefined();
  });
});

describe("translateRequest end-to-end Responses reasoning preservation and clamping", () => {
  const chatReq = (extra) => ({
    messages: [{ role: "user", content: "hi" }],
    ...extra,
  });
  const responsesReq = (extra) => ({
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    ...extra,
  });

  it.each([
    "openai-compatible-responses-subq",
    "openai-compatible-chat-subq",
  ])("preserves reasoning.summary ('detailed', 'concise', 'none') for openai-responses -> openai-responses on %s", (provider) => {
    for (const summary of ["detailed", "concise", "none"]) {
      const out = translateRequest(
        FORMATS.OPENAI_RESPONSES,
        FORMATS.OPENAI_RESPONSES,
        "gpt-5",
        responsesReq({ reasoning: { effort: "high", summary, generate_summary: "concise" } }),
        true,
        {},
        provider
      );
      expect(out.reasoning).toEqual({
        effort: "high",
        summary,
        generate_summary: "concise",
      });
      expect(out.reasoning_effort).toBeUndefined();
    }
  });

  it.each([
    "openai-compatible-chat-subq",
    "openai-compatible-responses-subq",
  ])("preserves reasoning.summary ('detailed', 'concise', 'none') for Chat -> openai-responses on %s", (provider) => {
    for (const summary of ["detailed", "concise", "none"]) {
      const out = translateRequest(
        FORMATS.OPENAI,
        FORMATS.OPENAI_RESPONSES,
        "gpt-5",
        chatReq({ reasoning: { effort: "high", summary } }),
        true,
        {},
        provider
      );
      expect(out.reasoning).toEqual({ effort: "high", summary });
      expect(out.reasoning_effort).toBeUndefined();
    }
  });

  it("translates Chat reasoning_effort:'none' on gpt-5 to reasoning:{effort:'none'} without forcing summary:'auto'", () => {
    for (const provider of ["openai-compatible-chat-subq", "openai-compatible-responses-subq"]) {
      const out = translateRequest(
        FORMATS.OPENAI,
        FORMATS.OPENAI_RESPONSES,
        "gpt-5",
        chatReq({ reasoning_effort: "none" }),
        true,
        {},
        provider
      );
      expect(out.reasoning).toEqual({ effort: "none" });
      expect(out.reasoning_effort).toBeUndefined();
    }
  });

  it("clamps subq-savant-1.4 end-to-end via translateRequest (Chat -> openai-responses)", () => {
    const expected = { none: "low", minimal: "low", medium: "high", xhigh: "max", ultra: "max" };
    for (const [asked, clamped] of Object.entries(expected)) {
      const out = translateRequest(
        FORMATS.OPENAI,
        FORMATS.OPENAI_RESPONSES,
        "subq-savant-1.4",
        chatReq({ reasoning_effort: asked }),
        true,
        {},
        "openai-compatible-chat-subq"
      );
      expect(out.reasoning).toEqual({ effort: clamped, summary: "auto" });
      expect(out.reasoning_effort).toBeUndefined();
    }
  });
});
