// Review-list decisions: a user Remove/Disable/Dismiss on a "needs your
// review" entry applies through the same lease + single-transaction apply
// path as a sweep, removes the entry, and is keyed by (id, type).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let decideReviewEntry;
let decideAllReviewEntries;

const PROVIDER = "openai";
const ALIAS = "openai";
const AT = "2026-12-16T10:00:00.000Z";
const entry = (id, type = "llm") => ({
  id, type, reasonCode: "possibly_discontinued", status: 404, at: AT,
});
const shown = (...entries) => entries.map((e) => ({ id: e.id, type: e.type, at: e.at }));

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-mh-review-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  ({ decideReviewEntry, decideAllReviewEntries } = await import("@/lib/modelHealth/review.js"));
  await db.initDb();
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

beforeEach(async () => {
  for (const m of await db.getCustomModels()) {
    await db.deleteCustomModel({ providerAlias: m.providerAlias, id: m.id, type: m.type || "llm" });
  }
  for (const combo of await db.getCombos()) await db.deleteCombo(combo.id);
  await db.clearRemovedModels(ALIAS, null);
  await db.setReviewEntries(ALIAS, []);
  await db.enableModels(ALIAS, null);
});

describe("decideReviewEntry", () => {
  it("dismiss removes only the entry; the model is untouched", async () => {
    await db.setReviewEntries(ALIAS, [entry("m1"), entry("m2")]);
    const out = await decideReviewEntry({ providerId: PROVIDER, modelId: "m1", type: "llm", at: AT, action: "dismiss" });
    expect(out.status).toBe("ok");
    expect((await db.getReviewEntries(ALIAS)).map((e) => e.id)).toEqual(["m2"]);
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
    expect(await db.getDisabledByProvider(ALIAS)).toEqual([]);
  });

  it("remove on a custom model deletes the record, tombstones it, clears the entry", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "gone-1", type: "llm", name: "Gone" });
    await db.setReviewEntries(ALIAS, [entry("gone-1")]);
    const out = await decideReviewEntry({ providerId: PROVIDER, modelId: "gone-1", type: "llm", at: AT, action: "remove" });
    expect(out.status).toBe("ok");
    expect(out.removed).toEqual(["gone-1"]);
    expect(await db.getCustomModels()).toEqual([]);
    expect(await db.getRemovedModels(ALIAS)).toMatchObject([{ id: "gone-1", type: "llm", reason: "discontinued" }]);
    expect(await db.getReviewEntries(ALIAS)).toEqual([]);
  });

  it("disable on a model with no custom record lands in the disabled list", async () => {
    await db.setReviewEntries(ALIAS, [entry("builtin-1")]);
    const out = await decideReviewEntry({ providerId: PROVIDER, modelId: "builtin-1", type: "llm", at: AT, action: "disable" });
    expect(out.status).toBe("ok");
    expect(out.disabled).toEqual(["builtin-1"]);
    expect(await db.getDisabledByProvider(ALIAS)).toEqual(["builtin-1"]);
    expect(await db.getReviewEntries(ALIAS)).toEqual([]);
  });

  it("actions are keyed by (id, type): removing (id,llm) leaves the (id,embedding) entry and record", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "dual", type: "llm", name: "Dual LLM" });
    await db.addCustomModel({ providerAlias: ALIAS, id: "dual", type: "embedding", name: "Dual EMB" });
    await db.setReviewEntries(ALIAS, [entry("dual", "llm"), entry("dual", "embedding")]);
    const out = await decideReviewEntry({ providerId: PROVIDER, modelId: "dual", type: "llm", at: AT, action: "remove" });
    expect(out.status).toBe("ok");
    expect((await db.getReviewEntries(ALIAS)).map((e) => `${e.id}:${e.type}`)).toEqual(["dual:embedding"]);
    expect((await db.getCustomModels()).map((m) => `${m.id}:${m.type}`)).toEqual(["dual:embedding"]);
  });

  it("missing entry → not_found, nothing written", async () => {
    const out = await decideReviewEntry({ providerId: PROVIDER, modelId: "nope", type: "llm", at: AT, action: "dismiss" });
    expect(out.status).toBe("not_found");
  });

  it("invalid action → invalid", async () => {
    await db.setReviewEntries(ALIAS, [entry("m1")]);
    const out = await decideReviewEntry({ providerId: PROVIDER, modelId: "m1", type: "llm", at: AT, action: "explode" });
    expect(out.status).toBe("invalid");
    expect((await db.getReviewEntries(ALIAS)).map((e) => e.id)).toEqual(["m1"]);
  });

  it("lease held by someone else → busy, entry retained", async () => {
    await db.setReviewEntries(ALIAS, [entry("m1")]);
    await db.acquireProviderLease(PROVIDER, "other-owner", 60_000);
    try {
      const out = await decideReviewEntry({ providerId: PROVIDER, modelId: "m1", type: "llm", at: AT, action: "dismiss" });
      expect(out.status).toBe("busy");
      expect((await db.getReviewEntries(ALIAS)).map((e) => e.id)).toEqual(["m1"]);
    } finally {
      await db.releaseProviderLease(PROVIDER, "other-owner");
    }
  });

  it("alias providerId (cx) → invalid even though it shares codex storage", async () => {
    await db.setReviewEntries("cx", [entry("m1")]);
    const out = await decideReviewEntry({ providerId: "cx", modelId: "m1", type: "llm", at: AT, action: "dismiss" });
    expect(out.status).toBe("invalid");
    expect((await db.getReviewEntries("cx")).map((e) => e.id)).toEqual(["m1"]);
    await db.setReviewEntries("cx", []);
  });

  it("missing/empty type → invalid (exact type required, no llm default)", async () => {
    await db.setReviewEntries(ALIAS, [entry("m1")]);
    expect((await decideReviewEntry({ providerId: PROVIDER, modelId: "m1", at: AT, action: "dismiss" })).status).toBe("invalid");
    expect((await decideReviewEntry({ providerId: PROVIDER, modelId: "m1", type: "", at: AT, action: "dismiss" })).status).toBe("invalid");
    expect((await db.getReviewEntries(ALIAS)).map((e) => e.id)).toEqual(["m1"]);
  });

  it("custom remove without a builtin shadow does NOT disable the id", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "only-custom-1", type: "llm", name: "Only" });
    await db.setReviewEntries(ALIAS, [entry("only-custom-1")]);
    const out = await decideReviewEntry({ providerId: PROVIDER, modelId: "only-custom-1", type: "llm", at: AT, action: "remove" });
    expect(out.status).toBe("ok");
    expect(out.removed).toEqual(["only-custom-1"]);
    expect(await db.getCustomModels()).toEqual([]);
    expect(await db.getDisabledByProvider(ALIAS)).not.toContain("only-custom-1");
  });

  it("disable with a custom sibling type → refused as conflict, entry kept, id stays enabled", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "sib-1", type: "embedding", name: "Sib" });
    await db.setReviewEntries(ALIAS, [entry("sib-1", "llm")]);
    const out = await decideReviewEntry({ providerId: PROVIDER, modelId: "sib-1", type: "llm", at: AT, action: "disable" });
    expect(out.status).toBe("conflict");
    expect(await db.getDisabledByProvider(ALIAS)).toEqual([]);
    expect((await db.getCustomModels()).map((m) => m.type)).toEqual(["embedding"]);
    expect((await db.getReviewEntries(ALIAS)).map((e) => e.id)).toEqual(["sib-1"]);
  });

  it("aborted signal → cancelled, entry retained, model untouched", async () => {
    await db.setReviewEntries(ALIAS, [entry("m1")]);
    const controller = new AbortController();
    controller.abort();
    const out = await decideReviewEntry({ providerId: PROVIDER, modelId: "m1", type: "llm", at: AT, action: "remove", signal: controller.signal });
    expect(out.status).toBe("cancelled");
    expect((await db.getReviewEntries(ALIAS)).map((e) => e.id)).toEqual(["m1"]);
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
  });
});

async function currentGeneration(id) {
  const adapter = await db.getAdapter();
  return db.getModelGenerationTx(adapter, ALIAS, id);
}
async function bumpGeneration(id) {
  const adapter = await db.getAdapter();
  adapter.transaction(() => { db.bumpModelGenerationTx(adapter, ALIAS, id); });
}

describe("decisions are revalidated against the generation the sweep saw", () => {
  it("model replaced since the test (generation moved) → changed; nothing written, entry kept", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "swap-1", type: "llm", name: "Swap" });
    const generation = await currentGeneration("swap-1");
    await db.setReviewEntries(ALIAS, [{ ...entry("swap-1"), generation }]);
    await bumpGeneration("swap-1"); // e.g. the user re-imported a fresh copy
    const out = await decideReviewEntry({ providerId: PROVIDER, modelId: "swap-1", type: "llm", at: AT, action: "remove" });
    expect(out.status).toBe("changed");
    expect((await db.getCustomModels()).map((m) => m.id)).toContain("swap-1");
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
    expect((await db.getReviewEntries(ALIAS)).map((e) => e.id)).toEqual(["swap-1"]);
  });

  it("same generation → the decision applies", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "same-1", type: "llm", name: "Same" });
    const generation = await currentGeneration("same-1");
    await db.setReviewEntries(ALIAS, [{ ...entry("same-1"), generation }]);
    const out = await decideReviewEntry({ providerId: PROVIDER, modelId: "same-1", type: "llm", at: AT, action: "remove" });
    expect(out.status).toBe("ok");
    expect((await db.getCustomModels()).map((m) => m.id)).not.toContain("same-1");
  });
});

describe("decideAllReviewEntries (Apply all suggestions)", () => {
  it("discontinued → remove, not-in-plan → disable; applied entries leave the list", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "old-1", type: "llm", name: "Old" });
    const list = [entry("old-1"), { ...entry("plan-1"), reasonCode: "possibly_not_in_plan", status: 400 }];
    await db.setReviewEntries(ALIAS, list);
    const out = await decideAllReviewEntries({ providerId: PROVIDER, entries: shown(...list) });
    expect(out.status).toBe("ok");
    expect(out.results).toEqual([
      { id: "old-1", type: "llm", action: "remove", status: "ok" },
      { id: "plan-1", type: "llm", action: "disable", status: "ok" },
    ]);
    expect((await db.getCustomModels()).map((m) => m.id)).not.toContain("old-1");
    expect(await db.getDisabledByProvider(ALIAS)).toContain("plan-1");
    expect(await db.getReviewEntries(ALIAS)).toEqual([]);
  });

  it("a refused entry (type conflict) stays pending and is reported; the rest apply", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "sib-2", type: "embedding", name: "Sib" });
    const list = [
      { ...entry("sib-2", "llm"), reasonCode: "possibly_not_in_plan" },
      { ...entry("plan-2"), reasonCode: "possibly_not_in_plan" },
    ];
    await db.setReviewEntries(ALIAS, list);
    const out = await decideAllReviewEntries({ providerId: PROVIDER, entries: shown(...list) });
    expect(out.results).toEqual([
      { id: "sib-2", type: "llm", action: "disable", status: "conflict" },
      { id: "plan-2", type: "llm", action: "disable", status: "ok" },
    ]);
    expect((await db.getReviewEntries(ALIAS)).map((e) => e.id)).toEqual(["sib-2"]);
    expect(await db.getDisabledByProvider(ALIAS)).toEqual(["plan-2"]);
  });

  it("alias providerId → invalid", async () => {
    expect((await decideAllReviewEntries({ providerId: "cx", entries: shown(entry("m1")) })).status).toBe("invalid");
  });

  it("applies only the entries the user saw: one added or refreshed later is left pending", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "seen-1", type: "llm", name: "Seen" });
    await db.addCustomModel({ providerAlias: ALIAS, id: "late-1", type: "llm", name: "Late" });
    await db.addCustomModel({ providerAlias: ALIAS, id: "fresh-1", type: "llm", name: "Fresh" });
    const onScreen = [entry("seen-1"), entry("fresh-1")];
    // A later daily sweep added late-1 and refreshed fresh-1 (new `at`).
    await db.setReviewEntries(ALIAS, [
      entry("seen-1"),
      { ...entry("fresh-1"), at: "2026-12-17T03:00:00.000Z" },
      { ...entry("late-1"), at: "2026-12-17T03:00:00.000Z" },
    ]);
    const out = await decideAllReviewEntries({ providerId: PROVIDER, entries: shown(...onScreen) });
    expect(out.results).toEqual([
      { id: "seen-1", type: "llm", action: "remove", status: "ok" },
      { id: "fresh-1", type: "llm", action: "remove", status: "changed" },
    ]);
    const ids = (await db.getCustomModels()).map((m) => m.id);
    expect(ids).not.toContain("seen-1");
    expect(ids).toEqual(expect.arrayContaining(["late-1", "fresh-1"]));
    expect((await db.getReviewEntries(ALIAS)).map((e) => e.id).sort()).toEqual(["fresh-1", "late-1"]);
  });

  it("missing or empty selection → invalid, nothing applied", async () => {
    await db.setReviewEntries(ALIAS, [entry("m1")]);
    expect((await decideAllReviewEntries({ providerId: PROVIDER })).status).toBe("invalid");
    expect((await decideAllReviewEntries({ providerId: PROVIDER, entries: [] })).status).toBe("invalid");
    expect((await decideAllReviewEntries({ providerId: PROVIDER, entries: [{ id: "m1", type: "llm" }] })).status).toBe("invalid");
    expect(await db.getReviewEntries(ALIAS)).toHaveLength(1);
  });
});

describe("review list writes", () => {
  it("a decision drops only its own entry from the list as stored inside the transaction", async () => {
    const { applySweepActions } = await import("@/lib/modelHealth/apply.js");
    await db.setReviewEntries(ALIAS, [entry("keep-1"), entry("decided-1")]);
    await db.acquireProviderLease(PROVIDER, "test-owner", 60_000);
    try {
      // Another writer (e.g. a sweep under a different lease key for the
      // same storage) added late-1 after this decision read the list.
      await db.setReviewEntries(ALIAS, [entry("keep-1"), entry("decided-1"), entry("late-1")]);
      const out = await applySweepActions({
        providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: "test-owner", actions: [],
        review: { alias: ALIAS, entries: [entry("keep-1")], expectEntry: { id: "decided-1", type: "llm", at: AT } },
      });
      expect(out.status).toBe("applied");
      expect((await db.getReviewEntries(ALIAS)).map((e) => e.id).sort()).toEqual(["keep-1", "late-1"]);
    } finally {
      await db.releaseProviderLease(PROVIDER, "test-owner");
    }
  });
});

describe("decisions pin the suggestion the user saw (`at`)", () => {
  it("a suggestion refreshed by a later sweep → changed; nothing written, entry kept", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "re-1", type: "llm", name: "Re" });
    await db.setReviewEntries(ALIAS, [{ ...entry("re-1"), at: "2026-12-17T03:00:00.000Z" }]);
    const out = await decideReviewEntry({ providerId: PROVIDER, modelId: "re-1", type: "llm", at: AT, action: "remove" });
    expect(out.status).toBe("changed");
    expect((await db.getCustomModels()).map((m) => m.id)).toContain("re-1");
    expect(await db.getReviewEntries(ALIAS)).toHaveLength(1);
  });

  it("missing at → invalid", async () => {
    await db.setReviewEntries(ALIAS, [entry("m1")]);
    expect((await decideReviewEntry({ providerId: PROVIDER, modelId: "m1", type: "llm", action: "dismiss" })).status).toBe("invalid");
  });
});

describe("live-catalog providers: decision-time sibling check", () => {
  const LIVE = "openai-compatible-test-node";
  const LIVE_ALIAS = LIVE;

  it("disabling a flagged custom embedding is refused when the live list serves an LLM with the same id", async () => {
    await db.addCustomModel({ providerAlias: LIVE_ALIAS, id: "foo", type: "embedding", name: "Foo emb" });
    await db.setReviewEntries(LIVE_ALIAS, [{ ...entry("foo", "embedding"), reasonCode: "possibly_not_in_plan" }]);
    const out = await decideReviewEntry({
      providerId: LIVE, modelId: "foo", type: "embedding", at: AT, action: "disable",
      deps: { fetchLiveModels: async () => ({ models: [{ id: "foo", type: "llm" }, { id: "bar" }] }) },
    });
    expect(out.status).toBe("conflict");
    expect(await db.getDisabledByProvider(LIVE_ALIAS)).toEqual([]);
    expect(await db.getReviewEntries(LIVE_ALIAS)).toHaveLength(1);
    await db.setReviewEntries(LIVE_ALIAS, []);
  });

  it("removing a custom model that shadows a live copy also suppresses the live copy", async () => {
    await db.addCustomModel({ providerAlias: LIVE_ALIAS, id: "shadow", type: "llm", name: "Shadow" });
    await db.setReviewEntries(LIVE_ALIAS, [entry("shadow")]);
    const out = await decideReviewEntry({
      providerId: LIVE, modelId: "shadow", type: "llm", at: AT, action: "remove",
      deps: { fetchLiveModels: async () => ({ models: [{ id: "shadow" }] }) },
    });
    expect(out.status).toBe("ok");
    expect(await db.getDisabledByProvider(LIVE_ALIAS)).toEqual(["shadow"]);
    await db.enableModels(LIVE_ALIAS, null);
  });

  it("unreachable, failing or empty live list → unverifiable; nothing written", async () => {
    await db.addCustomModel({ providerAlias: LIVE_ALIAS, id: "u1", type: "llm", name: "U" });
    await db.setReviewEntries(LIVE_ALIAS, [entry("u1")]);
    for (const fetchLiveModels of [
      async () => { throw new Error("down"); },
      async () => ({ models: [] }),
      async () => ({ models: [{ id: "x" }], warningCode: "empty_list" }),
    ]) {
      const out = await decideReviewEntry({
        providerId: LIVE, modelId: "u1", type: "llm", at: AT, action: "remove", deps: { fetchLiveModels },
      });
      expect(out.status).toBe("unverifiable");
    }
    expect((await db.getCustomModels()).map((m) => m.id)).toContain("u1");
    expect(await db.getReviewEntries(LIVE_ALIAS)).toHaveLength(1);
    await db.setReviewEntries(LIVE_ALIAS, []);
  });
});
