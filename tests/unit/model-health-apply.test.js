// Task 8 — apply sweep actions atomically under lease.
// One transaction: lease check, generation revalidation, delete/disable,
// tombstones, alias pruning, combo pruning (skip-if-emptied). Rotation
// reset happens after commit.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let applySweepActions;

const PROVIDER = "providertest";
const ALIAS = "providertest";
const OWNER = "health-manual:test-owner";

async function gen(id) {
  const adapter = await db.getAdapter();
  return db.getModelGenerationTx(adapter, ALIAS, id);
}

async function lease(owner = OWNER) {
  await db.acquireProviderLease(PROVIDER, owner === OWNER ? "other-owner" : owner, 60_000).catch(() => {});
  await db.releaseProviderLease(PROVIDER, "other-owner");
  await db.acquireProviderLease(PROVIDER, owner, 60_000);
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-mh-apply-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  ({ applySweepActions } = await import("@/lib/modelHealth/apply.js"));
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
  for (const name of Object.keys(await db.getModelAliases())) await db.deleteModelAlias(name);
  for (const combo of await db.getCombos()) await db.deleteCombo(combo.id);
  await db.updateSettings({ comboStrategies: {} });
  await db.releaseProviderLease(PROVIDER, OWNER);
  await db.releaseProviderLease(PROVIDER, "other-owner");
  await db.clearRemovedModels(ALIAS, null);
  await db.setSuspects(ALIAS, {});
  await db.setReviewEntries(ALIAS, []);
  await db.enableModels(ALIAS, null);
});

describe("applySweepActions", () => {
  it("custom remove → record deleted (right type), tombstone discontinued, alias deleted", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "gone-1", type: "llm", name: "Gone" });
    await db.setModelAlias("myalias", `${ALIAS}/gone-1`);
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "gone-1", type: "llm", source: "custom", action: "remove",
        reasonCode: "model_not_found", status: 404, generation: await gen("gone-1"),
      }],
    });
    expect(out.status).toBe("applied");
    expect(out.removed.map((r) => r.id)).toEqual(["gone-1"]);
    expect(out.aliasesRemoved).toEqual(["myalias"]);
    expect(await db.getCustomModels()).toEqual([]);
    expect(await db.getModelAliases()).toEqual({});
    expect(await db.getRemovedModels(ALIAS)).toMatchObject([{ id: "gone-1", type: "llm", reason: "discontinued" }]);
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("remove collects EVERY matching user alias, not just the first", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "gone-2", type: "llm", name: "Gone2" });
    await db.setModelAlias("alias-a", `${ALIAS}/gone-2`);
    await db.setModelAlias("alias-b", `${PROVIDER}/gone-2`);
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "gone-2", type: "llm", source: "custom", action: "remove",
        reasonCode: "model_not_found", status: 404, generation: await gen("gone-2"),
      }],
    });
    expect([...out.aliasesRemoved].sort()).toEqual(["alias-a", "alias-b"]);
    expect(await db.getModelAliases()).toEqual({});
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("combo member stored under the compatible node prefix is pruned", async () => {
    await db.createProviderNode({ id: PROVIDER, type: "openai-compatible", name: "Node", prefix: "nodepfx" });
    await db.createCombo({ name: "pfx-combo", models: ["nodepfx/m-1", "x/keep"] });
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "m-1", type: "llm", source: "live", action: "disable",
        reasonCode: "not_in_plan", status: 403, generation: await gen("m-1"),
      }],
    });
    expect(out.combosChanged.map((c) => c.name)).toEqual(["pfx-combo"]);
    expect((await db.getComboByName("pfx-combo")).models).toEqual(["x/keep"]);
    await db.releaseProviderLease(PROVIDER, OWNER);
    await db.deleteProviderNode(PROVIDER);
  });

  it("custom remove with shadowed builtin/live copies also disables the id", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "gone-3", type: "llm", name: "Gone3" });
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "gone-3", type: "llm", source: "custom", shadowedSources: ["live"], action: "remove",
        reasonCode: "model_not_found", status: 404, generation: await gen("gone-3"),
      }],
    });
    expect(out.status).toBe("applied");
    expect(await db.getCustomModels()).toEqual([]);
    expect(await db.getDisabledByProvider(ALIAS)).toContain("gone-3");
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("custom remove of one type leaves the same-id other type enabled and present", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "dual-apply", type: "llm", name: "Dual" });
    await db.addCustomModel({ providerAlias: ALIAS, id: "dual-apply", type: "embedding", name: "Dual" });
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "dual-apply", type: "llm", source: "custom", shadowedSources: ["live"], action: "remove",
        reasonCode: "model_not_found", status: 404, generation: await gen("dual-apply"),
      }],
    });
    expect(out.status).toBe("applied");
    expect(out.removed.map((r) => r.id)).toEqual(["dual-apply"]);
    const customs = await db.getCustomModels();
    expect(customs).toHaveLength(1);
    expect(customs[0]).toMatchObject({ id: "dual-apply", type: "embedding" });
    // The surviving other type must NOT be suppressed by disabling the id.
    expect(await db.getDisabledByProvider(ALIAS)).not.toContain("dual-apply");
    expect(await db.getRemovedModels(ALIAS)).toMatchObject([{ id: "dual-apply", type: "llm", reason: "discontinued" }]);
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("tx revalidation drops action for id disabled mid-sweep even at current generation", async () => {
    await db.disableModels(ALIAS, ["mid-1"]); // user disabled it during the sweep (bumps generation)
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "mid-1", type: "llm", source: "builtin", action: "remove",
        reasonCode: "model_not_found", status: 404, generation: await gen("mid-1"),
      }],
    });
    expect(out.revalidationDropped).toEqual(["mid-1"]);
    expect(out.removed).toEqual([]);
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
    await db.releaseProviderLease(PROVIDER, OWNER);
    await db.enableModels(ALIAS, ["mid-1"]);
  });

  it("builtin remove → disabled + tombstone discontinued (no delete)", async () => {
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "builtin-1", type: "llm", source: "builtin", action: "remove",
        reasonCode: "model_deprecated", status: 404, generation: await gen("builtin-1"),
      }],
    });
    expect(out.status).toBe("applied");
    expect(await db.getDisabledByProvider(ALIAS)).toContain("builtin-1");
    expect(await db.getRemovedModels(ALIAS)).toMatchObject([{ id: "builtin-1", reason: "discontinued" }]);
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("disable → disabled + tombstone not_in_plan", async () => {
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "plan-1", type: "llm", source: "live", action: "disable",
        reasonCode: "not_in_plan", status: 403, generation: await gen("plan-1"),
      }],
    });
    expect(out.status).toBe("applied");
    expect(out.disabled.map((d) => d.id)).toEqual(["plan-1"]);
    expect(await db.getDisabledByProvider(ALIAS)).toContain("plan-1");
    expect(await db.getRemovedModels(ALIAS)).toMatchObject([{ id: "plan-1", reason: "not_in_plan" }]);
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("Review Focus #3: single-member combo untouched + skipped, model still actioned", async () => {
    await db.createCombo({ name: "solo", models: [`${ALIAS}/only-1`] });
    await db.createCombo({ name: "pair", models: [`${ALIAS}/only-1`, "other/m2"] });
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "only-1", type: "llm", source: "builtin", action: "disable",
        reasonCode: "not_in_plan", status: 403, generation: await gen("only-1"),
      }],
    });
    expect(out.status).toBe("applied");
    expect(out.combosSkipped).toEqual([expect.objectContaining({ name: "solo" })]);
    expect(out.combosChanged.map((c) => c.name)).toEqual(["pair"]);
    expect((await db.getComboByName("solo")).models).toEqual([`${ALIAS}/only-1`]);
    expect((await db.getComboByName("pair")).models).toEqual(["other/m2"]);
    expect(await db.getDisabledByProvider(ALIAS)).toContain("only-1");
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("lease not held → nothing written (suspects included)", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "keep-1", type: "llm" });
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "keep-1", type: "llm", source: "custom", action: "remove",
        reasonCode: "model_not_found", status: 404, generation: await gen("keep-1"),
      }],
      suspects: { alias: ALIAS, map: { "keep-1": { verdict: "remove", reasonCode: "model_not_found", firstSeenAt: "2026-12-16T00:00:00.000Z", source: "sweep" } } },
    });
    expect(out.status).toBe("lease_lost");
    expect(await db.getCustomModels()).toHaveLength(1);
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
    expect(await db.getSuspects(ALIAS)).toEqual({});
  });

  it("identical same-id re-import after the snapshot → revalidation dropped", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "reimp-1", type: "llm", name: "R" });
    const snapshot = await gen("reimp-1");
    await db.addCustomModel({ providerAlias: ALIAS, id: "reimp-1", type: "llm", name: "R" }); // identical re-import bumps
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "reimp-1", type: "llm", source: "custom", action: "remove",
        reasonCode: "model_not_found", status: 404, generation: snapshot,
      }],
    });
    expect(out.status).toBe("applied");
    expect(out.revalidationDropped).toEqual(["reimp-1"]);
    expect(out.removed).toEqual([]);
    expect(await db.getCustomModels()).toHaveLength(1);
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("a throw inside the transaction leaves the DB unchanged (rollback)", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "roll-1", type: "llm" });
    await lease();
    const circular = {};
    circular.self = circular;
    await expect(applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "roll-1", type: "llm", source: "custom", action: "remove",
        reasonCode: "model_not_found", status: 404, generation: await gen("roll-1"),
      }],
      suspects: { alias: ALIAS, map: circular },
    })).rejects.toThrow();
    // Default adapter (node:sqlite here). driver.js has no test force-switch
    // for sql.js, so the sql.js rollback run is not duplicated — see report.
    expect(await db.getCustomModels()).toHaveLength(1);
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
    expect(await db.getSuspects(ALIAS)).toEqual({});
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("suspects are written in the same transaction when the lease holds", async () => {
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [],
      suspects: { alias: ALIAS, map: { "s-1": { verdict: "disable", reasonCode: "not_in_plan", firstSeenAt: "2026-12-16T00:00:00.000Z", source: "sweep" } } },
    });
    expect(out.status).toBe("applied");
    expect(await db.getSuspects(ALIAS)).toMatchObject({ "s-1": { verdict: "disable" } });
    await db.releaseProviderLease(PROVIDER, OWNER);
  });
});

describe("applySweepActions: cancellation, review payload, (id,type) tombstones", () => {
  it("aborted signal → cancelled before the transaction; nothing written", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "keep-1", type: "llm", name: "Keep" });
    await lease();
    const controller = new AbortController();
    controller.abort();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER, signal: controller.signal,
      actions: [{
        id: "keep-1", type: "llm", source: "custom", action: "remove",
        reasonCode: "model_not_found", status: 404, generation: await gen("keep-1"),
      }],
      review: { alias: ALIAS, entries: [{ id: "keep-1", type: "llm", reasonCode: "possibly_discontinued", status: 404, at: "2026-12-16T10:00:00.000Z" }] },
    });
    expect(out.status).toBe("cancelled");
    expect((await db.getCustomModels()).map((m) => m.id)).toContain("keep-1");
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
    expect(await db.getReviewEntries(ALIAS)).toEqual([]);
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("review payload rides the same transaction as actions", async () => {
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [],
      review: { alias: ALIAS, entries: [{ id: "rev-1", type: "llm", reasonCode: "possibly_discontinued", status: 404, at: "2026-12-16T10:00:00.000Z" }] },
    });
    expect(out.status).toBe("applied");
    expect(await db.getReviewEntries(ALIAS)).toMatchObject([{ id: "rev-1", type: "llm", reasonCode: "possibly_discontinued", status: 404 }]);
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("lease lost → review payload not written", async () => {
    // No lease held by OWNER here.
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [],
      review: { alias: ALIAS, entries: [{ id: "rev-2", type: "llm", reasonCode: "possibly_discontinued", status: 404, at: "2026-12-16T10:00:00.000Z" }] },
    });
    expect(out.status).toBe("lease_lost");
    expect(await db.getReviewEntries(ALIAS)).toEqual([]);
  });

  it("tombstone for (id,embedding) does not block remove of custom (id,llm); generation null skips the generation check", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "dual-1", type: "llm", name: "Dual LLM" });
    await db.addCustomModel({ providerAlias: ALIAS, id: "dual-1", type: "embedding", name: "Dual EMB" });
    await db.addRemovedModels(ALIAS, [{ id: "dual-1", type: "embedding", reason: "discontinued" }]);
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "dual-1", type: "llm", source: "custom", action: "remove",
        reasonCode: "model_not_found", status: 404, generation: null,
      }],
    });
    expect(out.status).toBe("applied");
    expect(out.revalidationDropped).toEqual([]);
    const remaining = await db.getCustomModels();
    expect(remaining.map((m) => `${m.id}:${m.type}`)).toEqual(["dual-1:embedding"]);
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("idWideConfirmed:false custom remove → per-type delete only (no disable, no alias/combo effects)", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "wide-1", type: "llm", name: "Wide" });
    await db.addCustomModel({ providerAlias: ALIAS, id: "wide-1", type: "embedding", name: "Wide" });
    await db.setModelAlias("wide-alias", `${ALIAS}/wide-1`);
    await db.createCombo({ name: "wide-combo", models: [`${ALIAS}/wide-1`, "other/keep"] });
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "wide-1", type: "llm", source: "custom", shadowedSources: ["builtin"], action: "remove",
        reasonCode: "model_not_found", status: 404, generation: await gen("wide-1"), idWideConfirmed: false,
      }],
    });
    expect(out.status).toBe("applied");
    expect((await db.getCustomModels()).map((m) => `${m.id}:${m.type}`)).toEqual(["wide-1:embedding"]);
    expect(await db.getDisabledByProvider(ALIAS)).not.toContain("wide-1");
    expect(await db.getModelAliases()).toMatchObject({ "wide-alias": `${ALIAS}/wide-1` });
    expect((await db.getComboByName("wide-combo")).models).toContain(`${ALIAS}/wide-1`);
    expect(out.combosChanged).toEqual([]);
    expect(await db.getRemovedModels(ALIAS)).toMatchObject([{ id: "wide-1", type: "llm", reason: "discontinued" }]);
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("idWideConfirmed:false builtin remove/disable → dropped and reported, nothing written for the id", async () => {
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [
        { id: "narrow-1", type: "llm", source: "builtin", action: "remove", reasonCode: "model_not_found", status: 404, generation: await gen("narrow-1"), idWideConfirmed: false },
        { id: "narrow-2", type: "llm", source: "builtin", action: "disable", reasonCode: "not_in_plan", status: 403, generation: await gen("narrow-2"), idWideConfirmed: false },
      ],
    });
    expect(out.status).toBe("applied");
    expect(out.revalidationDropped).toEqual(expect.arrayContaining(["narrow-1", "narrow-2"]));
    expect(out.removed).toEqual([]);
    expect(out.disabled).toEqual([]);
    expect(await db.getDisabledByProvider(ALIAS)).toEqual([]);
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("tombstone for the SAME (id,type) blocks the action", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "dual-2", type: "llm", name: "Dual2" });
    await db.addRemovedModels(ALIAS, [{ id: "dual-2", type: "llm", reason: "discontinued" }]);
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "dual-2", type: "llm", source: "custom", action: "remove",
        reasonCode: "model_not_found", status: 404, generation: await gen("dual-2"),
      }],
    });
    expect(out.revalidationDropped).toEqual(["dual-2"]);
    expect((await db.getCustomModels()).map((m) => m.id)).toContain("dual-2");
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("review expectEntry missing in DB → review_stale, nothing written", async () => {
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "ghost-1", type: "llm", source: "builtin", action: "disable",
        reasonCode: "not_in_plan", status: 403, generation: null,
      }],
      review: { alias: ALIAS, entries: [], expectEntry: { id: "ghost-1", type: "llm" } },
    });
    expect(out.status).toBe("review_stale");
    expect(await db.getDisabledByProvider(ALIAS)).toEqual([]);
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
    await db.releaseProviderLease(PROVIDER, OWNER);
  });

  it("review expectEntry present → applies and writes the remaining entries", async () => {
    await db.setReviewEntries(ALIAS, [{
      id: "keep-1", type: "llm", reasonCode: "possibly_not_in_plan", status: 403, at: "2026-12-16T10:00:00.000Z",
    }]);
    await lease();
    const out = await applySweepActions({
      providerId: PROVIDER, storageAlias: ALIAS, leaseOwner: OWNER,
      actions: [{
        id: "keep-1", type: "llm", source: "builtin", action: "disable",
        reasonCode: "not_in_plan", status: 403, generation: null,
      }],
      review: { alias: ALIAS, entries: [], expectEntry: { id: "keep-1", type: "llm" } },
    });
    expect(out.status).toBe("applied");
    expect(await db.getDisabledByProvider(ALIAS)).toContain("keep-1");
    expect(await db.getReviewEntries(ALIAS)).toEqual([]);
    await db.releaseProviderLease(PROVIDER, OWNER);
  });
});
