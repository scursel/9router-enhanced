import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

// UsageTable guard: keeps the a11y + responsiveness port from official
// 2e06cddc/ea51fca8 (present in official 17427458) while preserving the local
// fork fix from d0012f73 (group keys must wrap, never truncate, on phones).
describe("UsageTable a11y/responsiveness (source)", () => {
  const root = new URL("../../", import.meta.url);
  const src = readFileSync(
    new URL("src/app/(dashboard)/dashboard/usage/components/UsageTable.js", root),
    "utf8"
  );

  it("sorts through real buttons with aria-sort instead of clickable <th>", () => {
    expect(src).toContain("<button");
    expect(src).toContain('type="button"');
    expect(src).toContain("aria-sort={");
    expect(src).not.toContain("cursor-pointer hover:bg-bg-subtle");
    // No onClick directly on <th> (keyboard users can't reach it).
    expect(src).not.toMatch(/<th[^>]*onClick/);
  });

  it("group rows are keyboard-operable with visible focus and aria-expanded", () => {
    expect(src).toContain("tabIndex={0}");
    expect(src).toContain("aria-expanded={expanded.has(group.groupKey)}");
    expect(src).toContain('if (event.key === "Enter" || event.key === " ")');
    expect(src).toContain("focus-visible:ring-2 focus-visible:ring-primary/40");
    expect(src).toContain('onKeyDown={(event)');
  });

  it("keeps the table inside its frame at any viewport width", () => {
    expect(src).toContain("table-fixed");
    expect(src).toContain("<colgroup>");
    expect(src).toContain("FIXED_COL_WIDTHS");
    // Short value labels so numeric columns fit: no long "Input Tokens"-style labels.
    expect(src).not.toContain("Input Tokens");
    expect(src).not.toContain("Total Cost");
  });

  it("preserves the fork phone fix: group keys wrap (break-all), never truncate", () => {
    // Official 17427458 regresses d0012f73 here with `truncate`; the fork
    // keeps full names readable via wrapping + tooltip.
    expect(src).toContain("break-all");
    expect(src).toContain("title={group.groupKey}");
    const groupSpan =
      src.match(/<span[\s\S]*?title=\{group\.groupKey\}[\s\S]*?className=\{`([^`]*)`\}/)?.[1] ?? "";
    expect(groupSpan).toContain("break-all");
    expect(groupSpan).not.toContain("truncate");
  });

  it("keeps title optional so UsageStats (title=\"\") renders no empty header", () => {
    expect(src).toContain("{title ? (");
  });

  it("hides decorative glyphs from screen readers", () => {
    expect(src).toContain('aria-hidden="true"');
  });
});
