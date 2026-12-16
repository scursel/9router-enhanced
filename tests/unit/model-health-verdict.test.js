// Combine per-account probe results into one verdict.
// Catalog-absence rule (audit round 4): a not-found probe class on every
// account removes ONLY with independent catalog evidence (catalogAbsent);
// without it the same answers are a review suggestion. Plan evidence is
// NEVER an automatic disable — it is always review. Any ok → ok; any
// account/transient/capability/inconclusive/blocked vetoes everything.

import { describe, it, expect } from "vitest";
import { combineAccountResults } from "@/lib/modelHealth/verdict.js";

const ok = (connectionId = "a") => ({ connectionId, ok: true, status: 200 });
const fail = (connectionId, category, reasonCode, status = 400) => ({
  connectionId, ok: false, category, reasonCode, status,
});
const nf = (connectionId) => fail(connectionId, "not_found", "model_not_found", 404);

describe("combineAccountResults", () => {
  it("[quota, not_found] → none/account (quota vetoes)", () => {
    const r = combineAccountResults({
      results: [fail("a", "account", "quota", 429), nf("b")],
      vetoes: [],
      catalogAbsent: true,
    });
    expect(r).toMatchObject({ verdict: "none", vetoedBy: "account", reasonCode: "quota", status: 429 });
  });

  it("[not_found] + veto cooldown → none/blocked", () => {
    const r = combineAccountResults({
      results: [nf("a")],
      vetoes: [{ connectionId: "b", reasonCode: "cooldown" }],
      catalogAbsent: true,
    });
    expect(r).toMatchObject({ verdict: "none", vetoedBy: "blocked", reasonCode: "cooldown", status: null });
  });

  it("[not_found, not_found] + catalog absent everywhere → remove", () => {
    const r = combineAccountResults({
      results: [nf("a"), nf("b")],
      vetoes: [],
      catalogAbsent: true,
    });
    expect(r).toMatchObject({ verdict: "remove", reasonCode: "model_not_found", status: 404 });
  });

  it("[not_found, not_found] without catalog proof → review possibly_discontinued", () => {
    const r = combineAccountResults({ results: [nf("a"), nf("b")], vetoes: [] });
    expect(r).toMatchObject({ verdict: "review", reasonCode: "possibly_discontinued", status: 404 });
  });

  it("[not_found, not_found] catalogAbsent:false → review (model still listed)", () => {
    const r = combineAccountResults({ results: [nf("a"), nf("b")], vetoes: [], catalogAbsent: false });
    expect(r.verdict).toBe("review");
  });

  it("[not_found, not_in_plan] → review (plan evidence blocks removal, never disable)", () => {
    const r = combineAccountResults({
      results: [nf("a"), fail("b", "review", "possibly_not_in_plan", 403)],
      vetoes: [],
      catalogAbsent: true,
    });
    expect(r.verdict).toBe("review");
  });

  it("[not_in_plan result] → review possibly_not_in_plan, NEVER disable", () => {
    const r = combineAccountResults({ results: [fail("a", "not_in_plan", "not_in_plan", 403)], vetoes: [] });
    expect(r).toMatchObject({ verdict: "review", reasonCode: "possibly_not_in_plan" });
  });

  it("[ok, not_found] → ok", () => {
    const r = combineAccountResults({ results: [ok("a"), nf("b")], vetoes: [], catalogAbsent: true });
    expect(r).toMatchObject({ verdict: "ok", status: 200 });
  });

  it("[] → none/no_accounts", () => {
    const r = combineAccountResults({ results: [], vetoes: [] });
    expect(r).toMatchObject({ verdict: "none", vetoedBy: "no_accounts", reasonCode: "no_accounts", status: null });
  });

  it("transient failure vetoes with its reasonCode/status", () => {
    const r = combineAccountResults({
      results: [fail("a", "transient", "timeout", 0), nf("b")],
      vetoes: [],
      catalogAbsent: true,
    });
    expect(r).toMatchObject({ verdict: "none", vetoedBy: "transient", reasonCode: "timeout", status: 0 });
  });

  it("capability and inconclusive veto", () => {
    for (const cat of ["capability", "inconclusive"]) {
      const r = combineAccountResults({
        results: [fail("a", cat, cat === "capability" ? "capability" : "unknown", 400), nf("b")],
        vetoes: [],
        catalogAbsent: true,
      });
      expect(r).toMatchObject({ verdict: "none", vetoedBy: cat });
    }
  });

  it("accounts passthrough carries per-account status + reasonCode", () => {
    const r = combineAccountResults({
      results: [ok("a"), fail("b", "account", "quota", 429)],
      vetoes: [],
    });
    expect(r.accounts).toEqual([
      { connectionId: "a", ok: true, status: 200 },
      { connectionId: "b", ok: false, reasonCode: "quota", status: 429 },
    ]);
  });
});

describe("review verdicts block automatic action", () => {
  it("[review, review] → review possibly_discontinued", () => {
    const r = combineAccountResults({
      results: [fail("a", "review", "possibly_discontinued", 404), fail("b", "review", "possibly_discontinued", 404)],
      vetoes: [],
      catalogAbsent: true,
    });
    expect(r).toMatchObject({ verdict: "review", reasonCode: "possibly_discontinued", status: 404 });
  });

  it("[review possibly_not_in_plan x2] → review possibly_not_in_plan", () => {
    const r = combineAccountResults({
      results: [fail("a", "review", "possibly_not_in_plan", 403), fail("b", "review", "possibly_not_in_plan", 403)],
      vetoes: [],
    });
    expect(r).toMatchObject({ verdict: "review", reasonCode: "possibly_not_in_plan" });
  });

  it("[review, not_found] → review (unanimity broken, never remove)", () => {
    const r = combineAccountResults({
      results: [fail("a", "review", "possibly_discontinued", 404), nf("b")],
      vetoes: [],
      catalogAbsent: true,
    });
    expect(r.verdict).toBe("review");
  });

  it("[ok, review] → ok", () => {
    const r = combineAccountResults({
      results: [ok("a"), fail("b", "review", "possibly_discontinued", 404)],
      vetoes: [],
    });
    expect(r.verdict).toBe("ok");
  });

  it("[review, account] → none/account (blockers still win)", () => {
    const r = combineAccountResults({
      results: [fail("a", "review", "possibly_discontinued", 404), fail("b", "account", "quota", 429)],
      vetoes: [],
    });
    expect(r).toMatchObject({ verdict: "none", vetoedBy: "account" });
  });
});
