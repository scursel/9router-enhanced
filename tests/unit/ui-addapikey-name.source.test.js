import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

// Source tripwires for the AddApiKeyModal name prefill (JSX under src/app is
// outside the vitest transform include list). nextConnectionName itself is
// covered behaviorally in bulk-add-names.test.js.
describe("AddApiKeyModal name prefill guard (source)", () => {
  const root = new URL("../../", import.meta.url);
  const modal = readFileSync(new URL("src/app/(dashboard)/dashboard/providers/[id]/AddApiKeyModal.js", root), "utf8");

  it("only suggests a name while the user has not edited the field", () => {
    // Render-adjust guard (no effect setState, no eslint-disable): suggest
    // only when the edited marker is clear.
    expect(modal).not.toContain("eslint-disable");
    expect(modal).not.toContain("set-state-in-effect");
    expect(modal).toContain("} else if (!nameEdited) {");
    expect(modal).toContain("setNameEdited(true); setFormData({ ...formData, name: e.target.value })");
  });

  it("resets the guard when the dialog closes so reopening suggests again", () => {
    expect(modal).toContain("if (nameEdited) setNameEdited(false);");
  });

  it("marks auto-imported names as edited so refreshes do not overwrite them", () => {
    expect(modal).toContain("if (!formData.name) setNameEdited(true);");
  });
});
