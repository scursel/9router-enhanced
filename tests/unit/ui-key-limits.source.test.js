// Source tripwires: the Endpoint page must wire create/edit modals to
// KeyLimitFields, show badge/meter/note per key, and the shared
// SegmentedControl must accept ariaLabel (used by the limit-type switch).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const root = new URL("../../", import.meta.url);
const page = readFileSync(new URL("src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js", root), "utf8");
const draft = readFileSync(new URL("src/app/(dashboard)/dashboard/endpoint/components/keyAccessDraft.js", root), "utf8");
const segmented = readFileSync(new URL("src/shared/components/SegmentedControl.js", root), "utf8");

describe("Endpoint key-limits UI wiring (source)", () => {
  it("create modal carries the limit fields and surfaces server errors", () => {
    expect(page).toContain('<KeyLimitFields idPrefix="new-key"');
    expect(page).toContain("limitPayloadFromForm(newKeyLimits)");
    expect(page).toContain("setCreateError(data.error");
  });

  it("edit modal edits name + note + limits and saves them", () => {
    expect(page).toContain('title="Edit API Key"');
    expect(page).toContain('<KeyLimitFields idPrefix="edit-key"');
    expect(page).toContain("keyEditPatch(editKey,");
    expect(draft).toContain("note.trim()");
    expect(page).toContain("limitPayloadFromForm(editLimits)");
    expect(page).toContain("onClick={() => handleEditKey(key)}");
  });

  it("list row shows note, limit badge and meter", () => {
    expect(page).toContain("<KeyLimitBadge status={key.limitStatus}");
    expect(page).toContain("<KeyLimitMeter status={key.limitStatus}");
    expect(page).toContain("{key.note &&");
  });

  it("SegmentedControl exposes an accessible group label", () => {
    expect(segmented).toContain("ariaLabel");
    expect(segmented).toContain('role="group"');
    expect(segmented).toContain("aria-pressed={value === option.value}");
  });
});
