// Task 4 — combine per-account probe results into one verdict.
// Spec: any ok → ok; act only if every eligible account gave a definitive
// model answer; any account/transient/capability/inconclusive/blocked vetoes.

import { describe, it, expect } from "vitest";
import { combineAccountResults } from "@/lib/modelHealth/verdict.js";

const ok = (connectionId = "a") => ({ connectionId, ok: true, status: 200 });
const fail = (connectionId, category, reasonCode, status = 400) => ({
  connectionId, ok: false, category, reasonCode, status,
});

describe("combineAccountResults", () => {
  it("[quota, discontinued] → none/account (quota vetoes)", () => {
    const r = combineAccountResults({
      results: [fail("a", "account", "quota", 429), fail("b", "discontinued", "model_not_found", 404)],
      vetoes: [],
    });
    expect(r).toMatchObject({ verdict: "none", vetoedBy: "account", reasonCode: "quota", status: 429 });
  });

  it("[discontinued] + veto cooldown → none/blocked", () => {
    const r = combineAccountResults({
      results: [fail("a", "discontinued", "model_not_found", 404)],
      vetoes: [{ connectionId: "b", reasonCode: "cooldown" }],
    });
    expect(r).toMatchObject({ verdict: "none", vetoedBy: "blocked", reasonCode: "cooldown", status: null });
  });

  it("[discontinued, discontinued] → remove", () => {
    const r = combineAccountResults({
      results: [fail("a", "discontinued", "model_not_found", 404), fail("b", "discontinued", "model_not_found", 404)],
      vetoes: [],
    });
    expect(r).toMatchObject({ verdict: "remove", reasonCode: "model_not_found", status: 404 });
  });

  it("[discontinued, not_in_plan] → disable", () => {
    const r = combineAccountResults({
      results: [fail("a", "discontinued", "model_not_found", 404), fail("b", "not_in_plan", "not_in_plan", 403)],
      vetoes: [],
    });
    expect(r.verdict).toBe("disable");
  });

  it("[not_in_plan] → disable", () => {
    const r = combineAccountResults({ results: [fail("a", "not_in_plan", "not_in_plan", 403)], vetoes: [] });
    expect(r).toMatchObject({ verdict: "disable", reasonCode: "not_in_plan", status: 403 });
  });

  it("[ok, discontinued] → ok", () => {
    const r = combineAccountResults({
      results: [ok("a"), fail("b", "discontinued", "model_not_found", 404)],
      vetoes: [],
    });
    expect(r).toMatchObject({ verdict: "ok", status: 200 });
  });

  it("[] → none/no_accounts", () => {
    const r = combineAccountResults({ results: [], vetoes: [] });
    expect(r).toMatchObject({ verdict: "none", vetoedBy: "no_accounts", reasonCode: "no_accounts", status: null });
  });

  it("transient failure vetoes with its reasonCode/status", () => {
    const r = combineAccountResults({
      results: [ok("x") /* placeholder replaced below */, fail("a", "transient", "timeout", 0)],
      vetoes: [],
    });
    // ok present would win; use failure-only to pin transient veto:
    const r2 = combineAccountResults({
      results: [fail("a", "transient", "timeout", 0), fail("b", "discontinued", "model_not_found", 404)],
      vetoes: [],
    });
    expect(r2).toMatchObject({ verdict: "none", vetoedBy: "transient", reasonCode: "timeout", status: 0 });
    expect(r.verdict).toBe("ok");
  });

  it("capability and inconclusive veto", () => {
    for (const cat of ["capability", "inconclusive"]) {
      const r = combineAccountResults({
        results: [fail("a", cat, cat === "capability" ? "capability" : "unknown", 400), fail("b", "discontinued", "model_not_found", 404)],
        vetoes: [],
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

  it("[review, discontinued] → review (unanimity broken, never remove)", () => {
    const r = combineAccountResults({
      results: [fail("a", "review", "possibly_discontinued", 404), fail("b", "discontinued", "model_not_found", 404)],
      vetoes: [],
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
