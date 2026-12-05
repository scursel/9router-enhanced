import { describe, expect, it } from "vitest";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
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
