// Task 6 — KV tx helpers, tombstones (removedModels), suspects, provider
// leases, model generation counter, and health rules.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let rules;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-mh-repos-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  rules = await import("@/lib/modelHealth/rules.js");
  await db.initDb();
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

async function generation(alias, id) {
  const adapter = await db.getAdapter();
  return db.getModelGenerationTx(adapter, alias, id);
}

describe("model generation counter", () => {
  beforeEach(async () => {
    await db.deleteCustomModel({ providerAlias: "genp", id: "m1", type: "llm" }).catch(() => {});
    await db.clearRemovedModels("genp", null);
    await db.enableModels("genp", null);
  });

  it("starts at 0 and increments on identical same-id re-import", async () => {
    expect(await generation("genp", "never-touched-model")).toBe(0);
    await db.addCustomModel({ providerAlias: "genp", id: "m1", type: "llm", name: "M1" });
    const after1 = await generation("genp", "m1");
    expect(after1).toBeGreaterThan(0);
    await db.addCustomModel({ providerAlias: "genp", id: "m1", type: "llm", name: "M1" });
    expect(await generation("genp", "m1")).toBe(after1 + 1);
  });

  it("increments on delete, disable, enable, tombstone add and clear", async () => {
    await db.addCustomModel({ providerAlias: "genp", id: "m2", type: "llm" });
    let g = await generation("genp", "m2");
    await db.deleteCustomModel({ providerAlias: "genp", id: "m2", type: "llm" });
    expect(await generation("genp", "m2")).toBe(g + 1);
    g = await generation("genp", "m2");
    await db.disableModels("genp", ["m2"]);
    expect(await generation("genp", "m2")).toBe(g + 1);
    g = await generation("genp", "m2");
    await db.enableModels("genp", ["m2"]);
    expect(await generation("genp", "m2")).toBe(g + 1);
    g = await generation("genp", "m2");
    await db.addRemovedModels("genp", [{ id: "m2", type: "llm", reason: "discontinued" }]);
    expect(await generation("genp", "m2")).toBe(g + 1);
    g = await generation("genp", "m2");
    await db.clearRemovedModels("genp", ["m2"]);
    expect(await generation("genp", "m2")).toBe(g + 1);
  });
});

describe("removedModels tombstones", () => {
  beforeEach(async () => { await db.clearRemovedModels("tombp", null); });

  it("dedupes by (id,type) and replaces reason", async () => {
    await db.addRemovedModels("tombp", [{ id: "m1", type: "llm", reason: "discontinued" }]);
    await db.addRemovedModels("tombp", [{ id: "m1", type: "llm", reason: "user" }]);
    await db.addRemovedModels("tombp", [{ id: "m1", type: "embedding", reason: "user" }]);
    const rows = await db.getRemovedModels("tombp");
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.type === "llm")).toMatchObject({ id: "m1", reason: "user" });
    expect(rows.find((r) => r.type === "llm").at).toBeTypeOf("string");
  });

  it("clear by ids removes matching entries; null clears all", async () => {
    await db.addRemovedModels("tombp", [
      { id: "m1", type: "llm", reason: "user" },
      { id: "m2", type: "llm", reason: "not_in_plan" },
    ]);
    await db.clearRemovedModels("tombp", ["m1"]);
    expect((await db.getRemovedModels("tombp")).map((r) => r.id)).toEqual(["m2"]);
    await db.clearRemovedModels("tombp", null);
    expect(await db.getRemovedModels("tombp")).toEqual([]);
  });
});

describe("modelHealthSuspects", () => {
  beforeEach(async () => { await db.setSuspects("suspp", {}); });

  it("set/get round-trips and empty map deletes the row", async () => {
    const map = { m1: { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: "2026-12-16T00:00:00.000Z", source: "sweep" } };
    await db.setSuspects("suspp", map);
    expect(await db.getSuspects("suspp")).toEqual(map);
    await db.setSuspects("suspp", {});
    expect(await db.getSuspects("suspp")).toEqual({});
    const adapter = await db.getAdapter();
    expect(adapter.get(`SELECT value FROM kv WHERE scope = 'modelHealthSuspects' AND key = 'suspp'`)).toBeUndefined();
  });
});

describe("provider leases", () => {
  it("second owner blocked; wrong owner cannot release or renew", async () => {
    expect(await db.acquireProviderLease("leasep", "owner-1", 60_000)).toBe(true);
    expect(await db.acquireProviderLease("leasep", "owner-2", 60_000)).toBe(false);
    expect(await db.renewProviderLease("leasep", "owner-2", 60_000)).toBe(false);
    await db.releaseProviderLease("leasep", "owner-2");
    expect(await db.acquireProviderLease("leasep", "owner-2", 60_000)).toBe(false);
    await db.releaseProviderLease("leasep", "owner-1");
    expect(await db.acquireProviderLease("leasep", "owner-2", 60_000)).toBe(true);
    await db.releaseProviderLease("leasep", "owner-2");
  });

  it("expired lease can be taken; old owner's renew then fails", async () => {
    expect(await db.acquireProviderLease("leasep2", "old", -1000)).toBe(true); // already expired
    expect(await db.acquireProviderLease("leasep2", "new", 60_000)).toBe(true);
    expect(await db.renewProviderLease("leasep2", "old", 60_000)).toBe(false);
    await db.releaseProviderLease("leasep2", "new");
  });

  it("isLeaseHeldTx reflects ownership and expiry inside a transaction", async () => {
    const adapter = await db.getAdapter();
    expect(await db.acquireProviderLease("leasep3", "o1", 60_000)).toBe(true);
    let held;
    adapter.transaction(() => { held = db.isLeaseHeldTx(adapter, "leasep3", "o1"); });
    expect(held).toBe(true);
    adapter.transaction(() => { held = db.isLeaseHeldTx(adapter, "leasep3", "other"); });
    expect(held).toBe(false);
    await db.releaseProviderLease("leasep3", "o1");
  });
});

describe("health rules", () => {
  it("two concurrent saveHealthRule calls both persist", async () => {
    await Promise.all([
      rules.saveHealthRule("rulep-a", { enabled: true }),
      rules.saveHealthRule("rulep-b", { enabled: true }),
    ]);
    const all = await rules.listHealthRules();
    expect(all["rulep-a"]).toMatchObject({ enabled: true });
    expect(all["rulep-b"]).toMatchObject({ enabled: true });
    expect(all["rulep-a"].updatedAt).toBeTypeOf("string");
  });

  it("saveHealthSettings only merges enabled/lastRunAt/lastResult", async () => {
    await rules.saveHealthSettings({ enabled: true, lastRunAt: "2026-12-16T00:00:00.000Z", evil: "x" });
    const s = await rules.getHealthSettings();
    expect(s).toMatchObject({ enabled: true, lastRunAt: "2026-12-16T00:00:00.000Z" });
    expect(s.evil).toBeUndefined();
  });
});

describe("removeModelFromCombosTx skipIfEmptied", () => {
  beforeEach(async () => {
    for (const combo of await db.getCombos()) await db.deleteCombo(combo.id);
    await db.updateSettings({ comboStrategies: {} });
  });

  it("leaves a single-member combo untouched and reports it as skipped", async () => {
    await db.createCombo({ name: "solo", models: ["or/gpt-5"] });
    await db.createCombo({ name: "pair", models: ["or/gpt-5", "bai/m1"] });
    const adapter = await db.getAdapter();
    let out;
    adapter.transaction(() => {
      out = db.removeModelFromCombosTx(adapter, ["or/gpt-5"], { skipIfEmptied: true });
    });
    expect(out.skipped).toEqual([expect.objectContaining({ name: "solo" })]);
    expect(out.combos.map((c) => c.name)).toEqual(["pair"]);
    expect((await db.getComboByName("solo")).models).toEqual(["or/gpt-5"]);
    expect((await db.getComboByName("pair")).models).toEqual(["bai/m1"]);
  });

  it("a skipped combo keeps its fusion judge even when the judge is the removed model", async () => {
    await db.createCombo({ name: "solo-judge", models: ["or/gpt-5"] });
    await db.createCombo({ name: "pair-judge", models: ["or/gpt-5", "bai/m1"] });
    await db.updateSettings({ comboStrategies: {
      "solo-judge": { judgeModel: "or/gpt-5" },
      "pair-judge": { judgeModel: "or/gpt-5" },
    } });
    const adapter = await db.getAdapter();
    let out;
    adapter.transaction(() => {
      out = db.removeModelFromCombosTx(adapter, ["or/gpt-5"], { skipIfEmptied: true });
    });
    expect(out.skipped.map((c) => c.name)).toEqual(["solo-judge"]);
    expect(out.combos.map((c) => c.name)).toEqual(["pair-judge"]);
    expect(out.combos[0].judgeCleared).toBe(true);
    const strategies = (await db.getSettings()).comboStrategies;
    expect(strategies["solo-judge"].judgeModel).toBe("or/gpt-5");
    expect(strategies["pair-judge"].judgeModel).toBeNull();
  });

  it("legacy removeModelFromCombos still empties single-member combos", async () => {
    await db.createCombo({ name: "solo2", models: ["or/gpt-5"] });
    const summary = await db.removeModelFromCombos(["or/gpt-5"]);
    expect(summary[0]).toMatchObject({ name: "solo2", remainingCount: 0, judgeCleared: false });
    expect((await db.getComboByName("solo2")).models).toEqual([]);
  });
});

describe("getAllReviewEntries across aliases", () => {
  beforeEach(async () => {
    await db.setReviewEntries("allrev-a", []);
    await db.setReviewEntries("allrev-b", []);
  });
  it("flattens entries from every alias (manual-only providers included)", async () => {
    await db.setReviewEntries("allrev-a", [
      { id: "m1", type: "llm", reasonCode: "possibly_discontinued", status: 404, at: "2026-12-16T10:00:00.000Z" },
    ]);
    await db.setReviewEntries("allrev-b", [
      { id: "m2", type: "embedding", reasonCode: "possibly_not_in_plan", status: 403, at: "2026-12-16T10:00:00.000Z" },
      { id: "m3", type: "llm", reasonCode: "possibly_discontinued", status: 404, at: "2026-12-16T10:00:00.000Z" },
    ]);
    const all = await db.getAllReviewEntries();
    const mine = all.filter((e) => ["m1", "m2", "m3"].includes(e.id));
    expect(mine).toHaveLength(3);
    expect(mine).toMatchObject([
      { id: "m1" },
      { id: "m2", type: "embedding" },
      { id: "m3" },
    ]);
  });
});
