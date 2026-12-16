// Audit round — dashboard UI contracts:
// - ImportModelsModal consumes reasonCode/status (never raw event.error) and
//   allows explicit restoration of removed+alreadyImported candidates.
// - CompatibleModelsSection shows disabled state with per-model Enable.
// - AutoModelHealthCard reads persisted settings after Run Now (no
//   fictitious lastRunAt) and shows lastResult even when lastRunAt is null.
// - ModelHealthSection counts progress per pass (pass 2 never exceeds total).

import fs from "node:fs";
import { describe, it, expect } from "vitest";

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
const MODAL = read("../../src/app/(dashboard)/dashboard/providers/[id]/ImportModelsModal.js");
const COMPAT = read("../../src/app/(dashboard)/dashboard/providers/[id]/CompatibleModelsSection.js");
const PAGE = read("../../src/app/(dashboard)/dashboard/providers/[id]/page.js");
const CARD = read("../../src/app/(dashboard)/dashboard/profile/AutoModelHealthCard.js");
const SECTION = read("../../src/app/(dashboard)/dashboard/providers/[id]/ModelHealthSection.js");
const AUTO_ROUTE = read("../../src/app/api/models/health/auto/route.js");

describe("ImportModelsModal", () => {
  it("consumes reasonCode/status from probe events, never event.error text", () => {
    expect(MODAL).toContain("event.reasonCode");
    expect(MODAL).not.toContain("error: event.error");
    expect(MODAL).toContain("status={p.httpStatus}");
  });

  it("removed candidates stay selectable for explicit restoration", () => {
    expect(MODAL).toContain("c.alreadyImported && !c.removed");
  });
});

describe("CompatibleModelsSection disabled state", () => {
  it("receives disabled ids + enable callback and renders Enable controls", () => {
    expect(COMPAT).toContain("disabledModelIds");
    expect(COMPAT).toContain("onEnableModel");
    expect(COMPAT).toContain('translate("Enable")');
  });

  it("provider page wires disabled ids + enable handler through", () => {
    expect(PAGE).toContain("disabledModelIds={disabledModelIds}");
    expect(PAGE).toContain("onEnableModel={handleEnableModel}");
  });
});

describe("AutoModelHealthCard", () => {
  it("Run Now re-reads persisted settings instead of fabricating lastRunAt", () => {
    expect(CARD).not.toContain("lastRunAt: data.at");
    expect(CARD).toContain("fetchSettings()");
  });

  it("result block renders from lastResult independently of lastRunAt", () => {
    expect(CARD).toContain("lastResult && (");
    expect(CARD).not.toContain("{lastRunAt && lastResult && (");
  });

  it("shows lastResult.at independently — a newer failure is not masked by the previous success time", () => {
    expect(CARD).toContain("lastResultAt && (");
    // The old ternary preferred lastRunAt and hid lastResultAt whenever both existed.
    expect(CARD).not.toMatch(/\{\s*lastRunAt \? \(/);
  });
});

describe("ModelHealthSection review-only sweep (audit round 5)", () => {
  it("is a single pass: no confirmation pass, no automatic-removal summary", () => {
    expect(SECTION).not.toContain("confirmCount");
    expect(SECTION).not.toContain('translate("Removed")');
    expect(SECTION).toContain("Nothing is removed or disabled automatically");
  });

  it("offers Apply all suggestions behind a second click", () => {
    expect(SECTION).toContain('"apply_all"');
    expect(SECTION).toContain("confirmAll");
  });
});

describe("review UI (needs your review)", () => {
  it("ModelHealthSection lists pending review entries with Remove/Disable/Dismiss actions", () => {
    expect(SECTION).toContain("Needs your review");
    expect(SECTION).toContain("/review");
    expect(SECTION).toContain('translate("Remove")');
    expect(SECTION).toContain('translate("Disable")');
    expect(SECTION).toContain('translate("Dismiss")');
    expect(SECTION).toContain("data?.review");
  });

  it("sweep result view groups review entries instead of acting on them", () => {
    expect(SECTION).toContain("result.review");
  });

  it("profile card shows the pending-review count", () => {
    expect(CARD).toContain("reviewPending");
    expect(CARD).toContain("to review");
  });
});

describe("catalog-rule UI contracts (audit round 4)", () => {
  it("shows the model type next to the id (summary chips, review rows, suspects)", () => {
    expect(SECTION).toContain("(${entry.type})");
    expect(SECTION).toContain("s.type");
  });

  it("reports refused decisions (model changed / type conflict) instead of failing silently", () => {
    expect(SECTION).toContain("model_changed");
    expect(SECTION).toContain("type_conflict");
  });

  it("profile pending count spans every alias with review entries, not only ruled providers", () => {
    expect(AUTO_ROUTE).toContain("getAllReviewEntries");
    expect(AUTO_ROUTE).not.toContain("Object.keys(rules");
  });
});
