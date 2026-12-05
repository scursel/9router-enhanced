import { describe, expect, it } from "vitest";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

// docs.subq.ai/using-the-api/models documents low/high/max for subq-savant-1.4
// (medium/xhigh are accepted live but undocumented). The capabilities entry
// advertises the documented set, so out-of-catalog efforts must clamp into it —
// a client sending "medium" must not reach the wire with an effort the catalog
// never announced.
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
