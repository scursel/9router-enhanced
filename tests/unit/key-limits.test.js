// key-limits (8c6fb55a): per-key note, usage limit and expiry — schema,
// repo, import/export, middleware gate and routes. Banco temporário, offline.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import {
  isKeyExpired,
  limitPeriodBounds,
  keyLimitStatus,
  validateKeyLimitInput,
  formatLimitAmount,
} from "@/shared/utils/keyLimits.js";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

async function bootFresh() {
  delete global._dbAdapter;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  const { getAdapter } = await import("@/lib/db/driver.js");
  const adapter = await getAdapter();
  return { db, adapter };
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-key-limits-"));
  process.env.DATA_DIR = tempDir;
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("keyLimits utils", () => {
  it("validateKeyLimitInput: accepts missing fields, rejects malformed limit", () => {
    expect(validateKeyLimitInput({})).toEqual({ ok: true, value: {} });
    expect(validateKeyLimitInput({ limit: null, expiresAt: null }))
      .toEqual({ ok: true, value: { limit: null, expiresAt: null } });
    const good = validateKeyLimitInput({ limit: { type: "usd", value: 10, reset: "monthly" } });
    expect(good).toEqual({ ok: true, value: { limit: { type: "usd", value: 10, reset: "monthly" } } });
    expect(validateKeyLimitInput({ limit: { type: "brl", value: 10, reset: "monthly" } }).ok).toBe(false);
    expect(validateKeyLimitInput({ limit: { type: "usd", value: 0, reset: "monthly" } }).ok).toBe(false);
    expect(validateKeyLimitInput({ limit: { type: "tokens", value: 1.5, reset: "never" } }).ok).toBe(false);
    expect(validateKeyLimitInput({ expiresAt: "not-a-date" }).ok).toBe(false);
  });

  it("expiry: past date is expired, future is not", () => {
    expect(isKeyExpired({ expiresAt: new Date(Date.now() - 1000).toISOString() })).toBe(true);
    expect(isKeyExpired({ expiresAt: new Date(Date.now() + 60_000).toISOString() })).toBe(false);
    expect(isKeyExpired({ expiresAt: null })).toBe(false);
    expect(isKeyExpired({})).toBe(false);
  });

  it("keyLimitStatus: blocks at/over the limit, reports usage and reset", () => {
    const key = { limit: { type: "usd", value: 10, reset: "never" }, expiresAt: null };
    const blocked = keyLimitStatus(key, { cost: 10, tokens: 5 }, new Date("2026-12-12T12:00:00Z"));
    expect(blocked.blocked).toBe(true);
    expect(blocked.used).toBe(10);
    expect(blocked.resetsAt).toBe(null);
    const open = keyLimitStatus(key, { cost: 3.5, tokens: 1 }, new Date("2026-12-12T12:00:00Z"));
    expect(open.blocked).toBe(false);
    expect(open.used).toBe(3.5);
    const tkey = { limit: { type: "tokens", value: 100, reset: "daily" }, expiresAt: null };
    const t = keyLimitStatus(tkey, { cost: 999, tokens: 40 }, new Date("2026-12-12T12:00:00Z"));
    expect(t.used).toBe(40);
    expect(t.resetsAt).not.toBe(null);
    expect(keyLimitStatus({ limit: null, expiresAt: null }, { cost: 1e9, tokens: 1e12 })).toBe(null);
    expect(formatLimitAmount("usd", 3.2)).toMatch(/3\.20/);
    expect(limitPeriodBounds("never").start).toBe(null);
  });
});

describe("apiKeys repo: note / limit / expiresAt", () => {
  it("fresh columns exist; new keys default to unlimited and never-expiring", async () => {
    const { db, adapter } = await bootFresh();
    const cols = adapter.all(`PRAGMA table_info(apiKeys)`).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["note", "limitType", "limitValue", "limitReset", "expiresAt"]));
    const created = await db.createApiKey("fresh", "m1");
    expect(created.limit).toBe(null);
    expect(created.expiresAt).toBe(null);
    expect(created.note).toBe(null);
  });

  it("create/update round-trip note + limit + expiry; expiry blocks validateApiKey", async () => {
    const { db } = await bootFresh();
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const k = await db.createApiKey("budget", "m1", {
      limit: { type: "usd", value: 5, reset: "daily" },
      expiresAt: future,
    });
    expect(k.note).toBe(null);
    expect(await db.validateApiKey(k.key)).toBe(true);
    const updated = await db.updateApiKey(k.id, { note: "CI key", limit: { type: "tokens", value: 100, reset: "never" } });
    expect(updated.note).toBe("CI key");
    expect(updated.limit).toEqual({ type: "tokens", value: 100, reset: "never" });
    expect((await db.getApiKeyByKey(k.key)).note).toBe("CI key");
    await db.updateApiKey(k.id, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(await db.validateApiKey(k.key)).toBe(false);
  });

  it("getApiKeyPeriodUsage sums usageHistory in the current reset period", async () => {
    const { db, adapter } = await bootFresh();
    const k = await db.createApiKey("metered", "m1", { limit: { type: "usd", value: 100, reset: "never" } });
    adapter.run(
      `INSERT INTO usageHistory(timestamp, provider, model, apiKey, cost, promptTokens, completionTokens, status) VALUES(?, 'openai', 'm', ?, 2.5, 10, 20, 'ok')`,
      [new Date().toISOString(), k.key]
    );
    adapter.run(
      `INSERT INTO usageHistory(timestamp, provider, model, apiKey, cost, promptTokens, completionTokens, status) VALUES(?, 'openai', 'm', ?, 1.5, 5, 5, 'ok')`,
      [new Date().toISOString(), k.key]
    );
    expect(await db.getApiKeyPeriodUsage(k.key, "never")).toEqual({ cost: 4, tokens: 40 });
    const old = await db.getApiKeyPeriodUsage(k.key, "daily");
    expect(old.cost).toBeGreaterThanOrEqual(4);
    const start = limitPeriodBounds("daily").start;
    const before = new Date(start.getTime() - 1000).toISOString();
    adapter.run(
      `INSERT INTO usageHistory(timestamp, provider, model, apiKey, cost, promptTokens, completionTokens, status) VALUES(?, 'openai', 'm', ?, 99, 1, 1, 'ok')`,
      [before, k.key]
    );
    const daily = await db.getApiKeyPeriodUsage(k.key, "daily");
    expect(daily.cost).toBeCloseTo(4);
  });

  it("legacy rows (no new columns) read as unrestricted; sync adds columns in place", async () => {
    fs.mkdirSync(path.join(tempDir, "db"), { recursive: true });
    const { DatabaseSync } = await import("node:sqlite");
    const legacy = new DatabaseSync(path.join(tempDir, "db", "data.sqlite"));
    legacy.exec(`CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    legacy.exec(`INSERT INTO _meta(key, value) VALUES ('schemaVersion', '4'), ('backupSchemaVersion', '4')`);
    legacy.exec(`CREATE TABLE apiKeys (id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, name TEXT, machineId TEXT, isActive INTEGER DEFAULT 1, createdAt TEXT NOT NULL, accessRestricted INTEGER DEFAULT 0, accessAllow TEXT)`);
    legacy.prepare(`INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt) VALUES (?, ?, ?, ?, ?, ?)`)
      .run("k1", "sk-legacy-note-limit", "Legacy", "m", 1, "2026-09-01T00:00:00.000Z");
    legacy.close();
    const { db, adapter } = await bootFresh();
    const cols = adapter.all(`PRAGMA table_info(apiKeys)`).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["note", "limitType", "limitValue", "limitReset", "expiresAt"]));
    const idx = adapter.all(`PRAGMA index_list(usageHistory)`).map((r) => r.name);
    expect(idx).toContain("idx_uh_key_ts");
    const row = await db.getApiKeyByKey("sk-legacy-note-limit");
    expect(row.note).toBe(null);
    expect(row.limit).toBe(null);
    expect(row.expiresAt).toBe(null);
    expect(row.access).toEqual({ restricted: false, allow: [] });
  });

  it("export/import round-trips note+limit+expiry; legacy backups restore unlimited; malformed limit is refused", async () => {
    const { db } = await bootFresh();
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const k = await db.createApiKey("full", "m1", { limit: { type: "usd", value: 7, reset: "weekly" }, expiresAt: future });
    await db.updateApiKey(k.id, { note: "keep me" });
    const dump = await db.exportDb();
    const exported = dump.apiKeys.find((r) => r.id === k.id);
    expect(exported.limit).toEqual({ type: "usd", value: 7, reset: "weekly" });
    expect(exported.expiresAt).toBe(future);
    expect(exported.note).toBe("keep me");
    await db.importDb(dump);
    const back = await db.getApiKeyById(k.id);
    expect(back.limit).toEqual({ type: "usd", value: 7, reset: "weekly" });
    expect(back.expiresAt).toBe(future);
    expect(back.note).toBe("keep me");
    const legacy = { ...dump, apiKeys: dump.apiKeys.map(({ limit, expiresAt, note, ...rest }) => rest) };
    await db.importDb(legacy);
    const asLegacy = await db.getApiKeyById(k.id);
    expect(asLegacy.limit).toBe(null);
    expect(asLegacy.expiresAt).toBe(null);
    expect(asLegacy.note).toBe(null);
    const bad = { ...dump, apiKeys: [{ ...dump.apiKeys[0], limit: { type: "usd", value: -1, reset: "never" } }] };
    await expect(db.importDb(bad)).rejects.toThrow(/limit/i);
    expect((await db.getApiKeys()).length).toBe(1);
  });
});

describe("enforcement: checkKeyLimits", () => {
  it("expired → 401 key_expired; over-limit → 429 quota_exceeded (+ retry-after when periodic); clean passes", async () => {
    const { db, adapter } = await bootFresh();
    const { checkKeyLimits } = await import("@/sse/services/keyAccess.js");
    const expired = await checkKeyLimits({ name: "CI", id: "1", expiresAt: new Date(Date.now() - 1000).toISOString(), limit: null });
    expect(expired.status).toBe(401);
    expect(expired.headers.get("x-should-retry")).toBe("false");
    expect(JSON.stringify(await expired.json())).toMatch(/key_expired/);
    const clean = await checkKeyLimits({ name: "CI", id: "1", expiresAt: null, limit: null });
    expect(clean).toBe(null);
    // Real blocked path: usageHistory spend over the limit.
    const k = await db.createApiKey("capped", "m1", { limit: { type: "usd", value: 5, reset: "monthly" } });
    adapter.run(
      `INSERT INTO usageHistory(timestamp, provider, model, apiKey, cost, promptTokens, completionTokens, status) VALUES(?, 'openai', 'm', ?, 6, 1, 1, 'ok')`,
      [new Date().toISOString(), k.key]
    );
    const record = await db.getApiKeyByKey(k.key);
    const over = await checkKeyLimits(record);
    expect(over.status).toBe(429);
    expect(JSON.stringify(await over.clone().json())).toMatch(/quota_exceeded/);
    expect(over.headers.get("retry-after")).not.toBe(null);
    // Expired via repo record + validateApiKey gate agree.
    await db.updateApiKey(k.id, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(await db.validateApiKey(k.key)).toBe(false);
    const overExpired = await checkKeyLimits(await db.getApiKeyByKey(k.key));
    expect(overExpired.status).toBe(401);
  });
});
