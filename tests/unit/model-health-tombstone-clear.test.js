// Task 13 — manual resurrection clears tombstones.
// POST/DELETE /api/models/disabled and POST /api/combos/remove-model
// clear the model's tombstone (user intent
// overrides the sweep). Clearing happens before the route's own action.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let disabledHandlers;
let customHandlers;
let removeModelHandlers;

const ALIAS = "tomb-alias";

vi.mock("@/lib/auth/dashboardSession.js", () => ({
  verifyDashboardAuthToken: async (token) => token === "valid-admin-token",
}));
function req(method, url, body) {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json", cookie: "auth_token=valid-admin-token" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-mh-tomb-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  disabledHandlers = await import("@/app/api/models/disabled/route.js");
  customHandlers = await import("@/app/api/models/custom/route.js");
  removeModelHandlers = await import("@/app/api/combos/remove-model/route.js");
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

beforeEach(async () => {
  await db.clearRemovedModels(ALIAS, null);
  await db.clearRemovedModels("other-alias", null);
  await db.enableModels(ALIAS, null);
  for (const m of await db.getCustomModels()) {
    await db.deleteCustomModel({ providerAlias: m.providerAlias, id: m.id, type: m.type || "llm" });
  }
  for (const combo of await db.getCombos()) await db.deleteCombo(combo.id);
});

const tombstone = (id) => db.addRemovedModels(ALIAS, [{ id, type: "llm", reason: "discontinued" }]);

describe("manual resurrection clears tombstones", () => {
  it("POST /api/models/disabled clears the tombstone and disables", async () => {
    await tombstone("m1");
    const res = await disabledHandlers.POST(req("POST", "http://x/api/models/disabled", { providerAlias: ALIAS, ids: ["m1"] }));
    expect(res.status).toBe(200);
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
    expect(await db.getDisabledByProvider(ALIAS)).toContain("m1");
  });

  it("DELETE /api/models/disabled (single id) clears the tombstone and re-enables", async () => {
    await tombstone("m1");
    await db.disableModels(ALIAS, ["m1"]);
    const res = await disabledHandlers.DELETE(req("DELETE", `http://x/api/models/disabled?providerAlias=${ALIAS}&id=m1`));
    expect(res.status).toBe(200);
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
    expect(await db.getDisabledByProvider(ALIAS)).not.toContain("m1");
  });

  it("DELETE /api/models/disabled (Enable All) clears only tombstones of ids actually re-enabled", async () => {
    await tombstone("m1");
    await db.addRemovedModels(ALIAS, [{ id: "m2", type: "llm", reason: "discontinued" }]);
    await db.disableModels(ALIAS, ["m1"]); // only m1 is actually disabled
    const res = await disabledHandlers.DELETE(req("DELETE", `http://x/api/models/disabled?providerAlias=${ALIAS}`));
    expect(res.status).toBe(200);
    expect(await db.getDisabledByProvider(ALIAS)).toEqual([]);
    // m2 was never re-enabled → its tombstone must survive.
    expect((await db.getRemovedModels(ALIAS)).map((r) => r.id)).toEqual(["m2"]);
  });

  it("DELETE /api/models/custom deletes the record and adds a user tombstone", async () => {
    await db.addCustomModel({ providerAlias: ALIAS, id: "m1", type: "llm" });
    const res = await customHandlers.DELETE(req("DELETE", `http://x/api/models/custom?providerAlias=${ALIAS}&id=m1&type=llm`));
    expect(res.status).toBe(200);
    const removed = await db.getRemovedModels(ALIAS);
    expect(removed).toHaveLength(1);
    expect(removed[0].id).toBe("m1");
    expect(removed[0].reason).toBe("user");
    expect(await db.getCustomModels()).toEqual([]);
  });

  it("POST /api/combos/remove-model prunes combos but does NOT clear tombstones", async () => {
    // Combo pruning is not a resurrection: clearing tombstones here let any
    // caller erase sweep/user deletions for arbitrary alias/id pairs.
    await tombstone("m1");
    await db.addRemovedModels("other-alias", [{ id: "m2", type: "llm", reason: "not_in_plan" }]);
    await db.createCombo({ name: "c1", models: [`${ALIAS}/m1`, "other-alias/m2", "x/keep"] });
    const res = await removeModelHandlers.POST(req("POST", "http://x/api/combos/remove-model", {
      candidates: [`${ALIAS}/m1`, "other-alias/m2"],
    }));
    expect(res.status).toBe(200);
    expect((await db.getRemovedModels(ALIAS)).map((r) => r.id)).toEqual(["m1"]);
    expect((await db.getRemovedModels("other-alias")).map((r) => r.id)).toEqual(["m2"]);
    expect((await db.getComboByName("c1")).models).toEqual(["x/keep"]);
  });

  it("POST /api/combos/remove-model without an admin session → 403, nothing pruned or cleared", async () => {
    await tombstone("m1");
    await db.createCombo({ name: "c1", models: [`${ALIAS}/m1`, "x/keep"] });
    const res = await removeModelHandlers.POST(new Request("http://x/api/combos/remove-model", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ candidates: [`${ALIAS}/m1`] }),
    }));
    expect(res.status).toBe(403);
    expect((await db.getComboByName("c1")).models).toEqual([`${ALIAS}/m1`, "x/keep"]);
    expect((await db.getRemovedModels(ALIAS)).map((r) => r.id)).toEqual(["m1"]);
  });

  it("POST /api/models/custom is never tombstone-blocked and clears the tombstone", async () => {
    await tombstone("m1");
    const res = await customHandlers.POST(req("POST", "http://x/api/models/custom", { providerAlias: ALIAS, id: "m1", type: "llm" }));
    expect(res.status).toBe(200);
    expect(await db.getCustomModels()).toHaveLength(1);
    expect(await db.getRemovedModels(ALIAS)).toEqual([]);
  });
});

describe("getInternalHeaders (no password login)", () => {
  it("never POSTs to /api/auth/login and set-cookies nothing", async () => {
    const { getInternalHeaders } = await import("@/lib/modelImport/internal.js");
    const fetchSpy = vi.fn(async () => { throw new Error("network must not be called"); });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy;
    try {
      const headers = await getInternalHeaders();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(headers["x-9r-cli-token"]).toBeTypeOf("string");
      expect(JSON.stringify(headers)).not.toContain("auth_token");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
