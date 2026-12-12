import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

// Source tripwires for ApiKeySelect regressions (JSX under src/app is outside
// the vitest transform include list — same convention as the other ui-*.source tests).
describe("ApiKeySelect picker regressions (source)", () => {
  const root = new URL("../../", import.meta.url);
  const picker = readFileSync(new URL("src/app/(dashboard)/dashboard/cli-tools/components/ApiKeySelect.js", root), "utf8");

  it("resets the custom draft when the picker is opened from the trigger, not via an effect", () => {
    expect(picker).toContain('onClick={() => { setDraftKey(""); setShowDraft(false); setPickerOpen(true); }}');
    expect(picker).not.toContain("[pickerOpen]);");
  });

  it("falls back to another key when the selected saved preset is deleted", () => {
    expect(picker).toContain("apiKeys[0]?.key");
    expect(picker).toContain("savedKeys.find((preset) => preset.name !== name)?.key");
    expect(picker).not.toContain('onChange("");');
  });

  it("keys picker rows by id (falling back to key+index), never by the raw key alone", () => {
    expect(picker).toContain("{apiKeys.map((key, idx) => (");
    expect(picker).toContain("key={key.id ?? `${key.key}:${idx}`}");
    expect(picker).not.toContain("key={key.key}");
  });

  it("prevents form submit on Enter and renders modal buttons as type=button", () => {
    expect(picker).toContain('if (event.key === "Enter") { event.preventDefault(); applyCustom(); }');
    expect(picker.match(/<Button type="button"/g)).toHaveLength(2);
  });
});
