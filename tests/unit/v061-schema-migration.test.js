// v0.6.1-enhanced.1 upgrade path: a DB written by the fork before this sync
// (SCHEMA_VERSION 4) must reach the merged schema (6) in place — one pre-change
// safety backup, the official apiKeys limit/note columns added, both usage
// indexes (fork idx_uh_conn_ts + official idx_uh_key_ts) present — and a second
// boot must be a no-op. An official v2 database must take the same single
// backup because the merge moved the schema under it too.
//
// The fixture is the fork's own v4 DDL, verbatim, rather than the tables this
// test happens to read: the upgrade must fill in every column and index a real
// pre-sync install had, not a hand-picked subset.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Pre-merge schema (f096b08e): SCHEMA_VERSION 4, the fork's own index included.
const FORK_V4_DDL = `
CREATE TABLE _meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL
);
CREATE TABLE providerConnections (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  authType TEXT NOT NULL,
  name TEXT,
  email TEXT,
  priority INTEGER,
  isActive INTEGER DEFAULT 1,
  data TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pc_provider ON providerConnections(provider);
CREATE INDEX IF NOT EXISTS idx_pc_provider_active ON providerConnections(provider, isActive);
CREATE INDEX IF NOT EXISTS idx_pc_priority ON providerConnections(provider, priority);
CREATE TABLE providerNodes (
  id TEXT PRIMARY KEY,
  type TEXT,
  name TEXT,
  data TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pn_type ON providerNodes(type);
CREATE TABLE proxyPools (
  id TEXT PRIMARY KEY,
  isActive INTEGER DEFAULT 1,
  testStatus TEXT,
  data TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pp_active ON proxyPools(isActive);
CREATE INDEX IF NOT EXISTS idx_pp_status ON proxyPools(testStatus);
CREATE TABLE apiKeys (
  id TEXT PRIMARY KEY,
  key TEXT UNIQUE NOT NULL,
  name TEXT,
  machineId TEXT,
  isActive INTEGER DEFAULT 1,
  createdAt TEXT NOT NULL,
  accessRestricted INTEGER DEFAULT 0,
  accessAllow TEXT
);
CREATE INDEX IF NOT EXISTS idx_ak_key ON apiKeys(key);
CREATE TABLE combos (
  id TEXT PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  kind TEXT,
  models TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_combo_name ON combos(name);
CREATE TABLE kv (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (scope, key)
);
CREATE INDEX IF NOT EXISTS idx_kv_scope ON kv(scope);
CREATE TABLE usageHistory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  usageEventId TEXT,
  timestamp TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  connectionId TEXT,
  apiKey TEXT,
  endpoint TEXT,
  promptTokens INTEGER DEFAULT 0,
  completionTokens INTEGER DEFAULT 0,
  cost REAL DEFAULT 0,
  status TEXT,
  tokens TEXT,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS idx_uh_ts ON usageHistory(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_uh_provider ON usageHistory(provider);
CREATE INDEX IF NOT EXISTS idx_uh_model ON usageHistory(model);
CREATE INDEX IF NOT EXISTS idx_uh_conn ON usageHistory(connectionId);
CREATE INDEX IF NOT EXISTS idx_uh_conn_ts ON usageHistory(connectionId, timestamp);
CREATE TABLE usageDaily (
  dateKey TEXT PRIMARY KEY,
  data TEXT NOT NULL
);
CREATE TABLE requestDetails (
  id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  connectionId TEXT,
  status TEXT,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rd_ts ON requestDetails(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_rd_provider ON requestDetails(provider);
CREATE INDEX IF NOT EXISTS idx_rd_model ON requestDetails(model);
CREATE INDEX IF NOT EXISTS idx_rd_conn ON requestDetails(connectionId);
`;

let tempDir;
const originalDataDir = process.env.DATA_DIR;

function writeLegacyDb(dir, { schemaVersion = 3, backupSchemaVersion = 4 } = {}) {
  fs.mkdirSync(path.join(dir, "db"), { recursive: true });
  const db = new DatabaseSync(path.join(dir, "db", "data.sqlite"));
  db.exec(FORK_V4_DDL);

  // Fork-era metadata: migration chain at 3, backup stamp at the fork's 4.
  const meta = db.prepare(`INSERT INTO _meta(key, value) VALUES (?, ?)`);
  meta.run("schemaVersion", String(schemaVersion));
  meta.run("backupSchemaVersion", String(backupSchemaVersion));
  meta.run("importStatus", "done");
  meta.run("migratedAt", "2026-11-30T12:00:00.000Z");

  db.exec(`INSERT INTO settings(id, data) VALUES (1, '{"theme":"dark","language":"pt-BR"}')`);

  const conn = db.prepare(`INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  conn.run("conn-claude-1", "claude", "oauth", "Claude 1", "ops@example.test", 1, 1,
    JSON.stringify({ providerSpecificData: { accessToken: "tok", refreshToken: "refresh", expiresAt: "2027-01-01T00:00:00.000Z", proxyPoolId: "pool-a", localBalance: { currency: "BRL", fxMode: "auto", amount: 42 } } }),
    "2026-10-01T08:00:00.000Z", "2026-12-01T09:00:00.000Z");
  conn.run("conn-cx-1", "codex", "oauth", "Codex 1", null, 2, 0,
    JSON.stringify({ providerSpecificData: { accessToken: "tok2", modelLock_gpt_5_4: "2026-12-11T13:00:00.000Z" } }),
    "2026-10-02T08:00:00.000Z", "2026-12-02T09:00:00.000Z");

  db.exec(`INSERT INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES ('node-qwen', 'openai-compatible', 'Qwen Self', '{"prefix":"qwen","baseUrl":"https://qwen.example.test/v1"}', '2026-10-03T08:00:00.000Z', '2026-10-03T08:00:00.000Z')`);

  db.exec(`INSERT INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES ('pool-a', 1, 'ok', '{"proxyUrl":"http://127.0.0.1:8888"}', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`);

  // Keys: unrestricted, restricted (allow list) and paused — none of them has
  // the v0.6.1 limit/expiry columns, which is exactly the upgrade under test.
  const key = db.prepare(`INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  key.run("key-open", "sk-legacy-open", "Main", "machine-1", 1, "2026-10-01T10:00:00.000Z", 0, null);
  key.run("key-restricted", "sk-legacy-restricted", "Scoped", "machine-1", 1, "2026-10-02T10:00:00.000Z", 1, JSON.stringify(["Main combo", "cx/gpt-5.4"]));
  key.run("key-paused", "sk-legacy-paused", "Paused", "machine-1", 0, "2026-10-03T10:00:00.000Z", 0, null);

  db.exec(`INSERT INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES ('combo-1', 'Main combo', 'llm', '["conn-claude-1"]', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`);

  db.exec(`INSERT INTO kv(scope, key, value) VALUES ('capabilities', 'overrides', '{"claude:claude-opus-4-7":{"contextWindow":1000000}}'), ('customModels', 'node-qwen', '[{"id":"qwen-max"}]')`);

  // Usage history attributed to the keys: one row today, one from last month.
  const usage = db.prepare(`INSERT INTO usageHistory(usageEventId, timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  usage.run("evt-1", "2026-12-11T09:00:00.000Z", "claude", "claude-opus-4-7", "conn-claude-1", "sk-legacy-open", "/v1/messages", 1000, 500, 0.5, "ok", null, null);
  usage.run("evt-2", "2026-12-11T09:05:00.000Z", "codex", "gpt-5.4", "conn-cx-1", "sk-legacy-restricted", "/v1/responses", 2000, 800, 1.25, "ok", null, null);
  usage.run("evt-3", "2026-11-02T09:05:00.000Z", "claude", "claude-opus-4-7", "conn-claude-1", "sk-legacy-open", "/v1/messages", 900, 100, 0.2, "ok", null, null);

  db.exec(`INSERT INTO usageDaily(dateKey, data) VALUES ('2026-12-11', '{"cost":1.75,"tokens":4300}')`);
  db.exec(`INSERT INTO requestDetails(id, timestamp, provider, model, connectionId, status, data) VALUES ('req-1', '2026-12-11T09:00:00.000Z', 'claude', 'claude-opus-4-7', 'conn-claude-1', 'ok', '{"tokens":1500}')`);

  db.close();
}

async function boot() {
  delete global._dbAdapter;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  const { getAdapter } = await import("@/lib/db/driver.js");
  return { db, adapter: await getAdapter() };
}

const backupDirs = () => {
  const dir = path.join(tempDir, "db", "backups");
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-v061-migration-"));
  process.env.DATA_DIR = tempDir;
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch { /* adapter may be sql.js */ }
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("v0.6.1 schema upgrade from a fork v4 database", () => {
  it("takes one pre-change backup, adds the official key-limit columns and both usage indexes, and keeps every legacy row", async () => {
    writeLegacyDb(tempDir);
    const { db, adapter } = await boot();

    const keyCols = adapter.all(`PRAGMA table_info(apiKeys)`).map((c) => c.name);
    expect(keyCols).toEqual(expect.arrayContaining([
      "accessRestricted", "accessAllow", "note", "limitType", "limitValue", "limitReset", "expiresAt",
    ]));

    const indexes = adapter.all(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'usageHistory'`).map((r) => r.name);
    expect(indexes).toEqual(expect.arrayContaining(["idx_uh_conn_ts", "idx_uh_key_ts"]));

    const backups = backupDirs();
    expect(backups.filter((d) => d.startsWith("schema-4-to-6"))).toHaveLength(1);

    // Every legacy key survives with its access restriction and no invented limit.
    const keys = await db.getApiKeys();
    expect(keys.map((k) => [k.id, k.name, k.isActive, k.access, k.limit, k.expiresAt])).toEqual([
      ["key-open", "Main", true, { restricted: false, allow: [] }, null, null],
      ["key-restricted", "Scoped", true, { restricted: true, allow: ["Main combo", "cx/gpt-5.4"] }, null, null],
      ["key-paused", "Paused", false, { restricted: false, allow: [] }, null, null],
    ]);
    expect(await db.validateApiKey("sk-legacy-open")).toBe(true);
    expect(await db.validateApiKey("sk-legacy-paused")).toBe(false);

    // Connections, nodes, pools, combos, kv, history and details are untouched.
    expect((await db.getProviderConnections()).map((c) => c.id).sort()).toEqual(["conn-claude-1", "conn-cx-1"]);
    expect((await db.getProviderNodes()).map((n) => n.id)).toEqual(["node-qwen"]);
    expect((await db.getCombos()).map((c) => c.name)).toEqual(["Main combo"]);
    expect(await db.getSettings()).toMatchObject({ theme: "dark", language: "pt-BR" });
    expect(adapter.get(`SELECT COUNT(*) AS n FROM usageHistory`).n).toBe(3);
    expect(adapter.get(`SELECT COUNT(*) AS n FROM requestDetails`).n).toBe(1);
    expect(adapter.get(`SELECT COUNT(*) AS n FROM usageDaily`).n).toBe(1);
    expect(adapter.all(`SELECT usageEventId FROM usageHistory ORDER BY id`).map((r) => r.usageEventId))
      .toEqual(["evt-1", "evt-2", "evt-3"]);

    // Fork data inside the connection blob survived: BRL balance + a model lock.
    // (the data blob is flattened onto the connection record by the repo)
    const claude = await db.getProviderConnectionById("conn-claude-1");
    expect(claude.providerSpecificData.localBalance).toEqual({ currency: "BRL", fxMode: "auto", amount: 42 });
    expect(claude.providerSpecificData.accessToken).toBe("tok");
    const codex = await db.getProviderConnectionById("conn-cx-1");
    expect(codex.providerSpecificData.modelLock_gpt_5_4).toBe("2026-12-11T13:00:00.000Z");
    expect(codex.isActive).toBe(false);
  });

  it("is a second-boot no-op: no extra backup, same rows, limits still readable", async () => {
    writeLegacyDb(tempDir);
    const first = await boot();
    await first.db.getApiKeys();
    const backupsAfterFirst = backupDirs();

    const second = await boot();
    const keys = await second.db.getApiKeys();
    expect(keys.map((k) => k.id)).toEqual(["key-open", "key-restricted", "key-paused"]);
    expect(backupDirs()).toEqual(backupsAfterFirst);
    expect(backupDirs().filter((d) => d.startsWith("schema-4-to-6"))).toHaveLength(1);
    expect(second.adapter.get(`SELECT value FROM _meta WHERE key = 'backupSchemaVersion'`).value).toBe("6");
  });

  it("upgrades an official v2 database with the same single backup", async () => {
    writeLegacyDb(tempDir, { schemaVersion: 2, backupSchemaVersion: 2 });
    await boot();
    expect(backupDirs().filter((d) => d.startsWith("schema-2-to-6"))).toHaveLength(1);
  });

  it("moves a v5 database to v6 with one backup, the replay cache table and every row intact", async () => {
    writeLegacyDb(tempDir, { schemaVersion: 3, backupSchemaVersion: 5 });
    const { db, adapter } = await boot();
    expect(backupDirs().filter((d) => d.startsWith("schema-5-to-6"))).toHaveLength(1);
    expect(adapter.get(`SELECT COUNT(*) AS n FROM thinkingCache`).n).toBe(0);
    expect((await db.getApiKeys()).map((k) => k.id)).toEqual(["key-open", "key-restricted", "key-paused"]);
    expect(adapter.get(`SELECT COUNT(*) AS n FROM usageHistory`).n).toBe(3);
    // Versioned migrations 002 and 003 had already run and must stay recorded.
    expect(adapter.get(`SELECT value FROM _meta WHERE key = 'schemaVersion'`).value).toBe("3");
  });

  it("keeps new limit/expiry fields on a key that already existed", async () => {
    writeLegacyDb(tempDir);
    const { db } = await boot();
    const updated = await db.updateApiKey("key-open", {
      note: "rotated 2026-12",
      limit: { type: "usd", value: 25, reset: "monthly" },
      expiresAt: "2027-03-01T00:00:00.000Z",
    });
    expect(updated.note).toBe("rotated 2026-12");
    expect(updated.limit).toEqual({ type: "usd", value: 25, reset: "monthly" });
    expect(updated.expiresAt).toBe("2027-03-01T00:00:00.000Z");
    // The restriction on a sibling key is untouched by the limit columns.
    expect((await db.getApiKeyById("key-restricted")).access).toEqual({ restricted: true, allow: ["Main combo", "cx/gpt-5.4"] });
  });
});
