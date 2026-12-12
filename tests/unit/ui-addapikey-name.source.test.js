import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

// Source tripwires for the AddApiKeyModal name prefill (JSX under src/app is
// outside the vitest transform include list). nextConnectionName itself is
// covered behaviorally in bulk-add-names.test.js.
describe("AddApiKeyModal name prefill guard (source)", () => {
  const root = new URL("../../", import.meta.url);
  const modal = readFileSync(new URL("src/app/(dashboard)/dashboard/providers/[id]/AddApiKeyModal.js", root), "utf8");

  it("only suggests a name while the user has not edited the field", () => {
    expect(modal).toContain("const nameEditedRef = useRef(false);");
    expect(modal).toContain("if (nameEditedRef.current) return;");
    expect(modal).toContain("nameEditedRef.current = true; setFormData({ ...formData, name: e.target.value })");
  });

  it("resets the guard when the dialog closes so reopening suggests again", () => {
    expect(modal).toContain("nameEditedRef.current = false;");
  });

  it("marks auto-imported names as edited so refreshes do not overwrite them", () => {
    expect(modal).toContain("if (!formData.name) nameEditedRef.current = true;");
  });
});
