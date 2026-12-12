import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

// UsageStats half of the official 2e06cddc/17427458 usage-table restyle,
// adapted to the fork (which adds provider/combo views the official lacks,
// and has no lg-inset/--lg-pane-tint tokens). The UsageTable half is guarded
// by ui-usagetable.source.test.js; this file pins the cross-file contract:
// UsageTable truncates every <td> under table-fixed, so UsageStats must hand
// it compact cells whose long text survives truncation as a title attribute.
describe("UsageStats cells/labels (source)", () => {
  const root = new URL("../../", import.meta.url);
  const stats = readFileSync(new URL("src/shared/components/UsageStats.js", root), "utf8");
  const table = readFileSync(
    new URL("src/app/(dashboard)/dashboard/usage/components/UsageTable.js", root),
    "utf8"
  );

  it("uses the short 'Last' column label everywhere, never 'Last Used'", () => {
    expect(stats).not.toContain("Last Used");
    // All six column sets (model/account/apiKey/endpoint + fork provider/combo).
    expect(stats.match(/label: "Last"/g)).toHaveLength(6);
  });

  it("compact cells only: no px-6 py-3 left in any summary/detail cell", () => {
    expect(stats).not.toContain("px-6 py-3");
    expect(stats).toContain("px-3 py-2.5");
  });

  it("long detail text carries title= so truncation never hides the value", () => {
    expect(stats).toContain("title={item.rawModel}");
    expect(stats).toContain("title={item.accountName ||");
    expect(stats).toContain("title={item.apiKeyMasked || item.keyName}");
    expect(stats).toContain("title={item.endpoint}");
    // Fork-only combo view follows the same rule (official has no combo view).
    expect(stats).toContain("title={item.comboName}");
  });

  it("preserves fork-only provider and combo views (absent upstream)", () => {
    expect(stats).toContain("PROVIDER_COLUMNS");
    expect(stats).toContain("COMBO_COLUMNS");
    expect(stats).toContain('case "provider"');
    expect(stats).toContain('case "combo"');
    expect(stats).toContain("buildComboSuccessMap");
    expect(stats).toContain("useComboStats");
    expect(stats).toContain('label: "Success %"');
  });

  it("only uses production liquid-glass tokens declared in globals.css", () => {
    const css = readFileSync(new URL("src/app/globals.css", root), "utf8");
    // lg-inset is a production utility (declared in globals.css, backed by
    // the 33b9df52 liquid-glass billing-identity work); usage here must be a
    // class reference to the declared utility, never a new local definition.
    expect(css).toContain(".lg-inset");
    expect(css).toContain("--lg-inset-bg");
    expect(stats).toContain("lg-inset");
    expect(stats).not.toContain("--lg-pane-tint");
    expect(stats).not.toContain(".lg-inset {");
  });

  it("toggle controls expose pressed state and visible keyboard focus", () => {
    expect(stats).toContain("aria-pressed={period === p.value}");
    expect(stats).toContain('aria-pressed={viewMode === "costs"}');
    expect(stats).toContain('aria-pressed={viewMode === "tokens"}');
    expect(stats).toContain("focus-visible:ring-2 focus-visible:ring-primary/40");
    expect(stats).toContain('aria-label={translate("Usage table grouping")}');
  });

  it("cross-file contract: UsageTable truncates td under table-fixed", () => {
    expect(table).toContain("table-fixed");
    expect(table).toContain("[&_td]:truncate");
    expect(table).toContain("{title ? (");
    expect(stats).toContain('title=""');
  });
});
