// Upstream v0.5.128 removed DEDUP_LINE_MAX so dedupLog never drops tail lines.
import { describe, expect, it } from "vitest";
import { dedupLog } from "../../open-sse/rtk/filters/dedupLog.js";

describe("dedupLog uncapped behavior (v0.5.128)", () => {
  it("preserves all unique lines beyond 2000 without truncating the tail", () => {
    const total = 3000;
    const input = Array.from({ length: total }, (_, i) => `const value${i} = compute(${i}); // line ${i}`).join("\n");
    const out = dedupLog(input);
    const lines = out.split("\n");

    expect(lines).toHaveLength(total);
    expect(out).not.toMatch(/truncated/i);
    expect(out).toContain(`const value${total - 1} `);
  });

  it("deduplicates consecutive identical lines across long inputs", () => {
    const lines = [
      ...Array.from({ length: 10 }, () => "INFO heartbeat ok"),
      ...Array.from({ length: 2100 }, (_, i) => `unique line ${i}`),
    ];
    const out = dedupLog(lines.join("\n"));
    expect(out).toContain("unique line 2099");
    expect(out).toMatch(/9 duplicate/i);
  });
});
