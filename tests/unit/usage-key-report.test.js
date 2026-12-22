import { DatabaseSync } from "node:sqlite";
import { afterAll, expect, it, vi } from "vitest";
import { GET as keys } from "@/app/api/usage/keys/route";
import { GET as stats } from "@/app/api/usage/stats/route";

vi.mock("@/lib/usageDb", () => import("@/lib/db/repos/usageRepo.js"));
vi.mock("@/lib/db/driver.js", () => ({
  getAdapter: () => ({ all: (sql, params = []) => db.prepare(sql).all(...params) }),
}));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getApiKeys: () => db.prepare("SELECT * FROM apiKeys").all(),
}));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({ getProviderConnections: () => [] }));
vi.mock("@/lib/db/repos/nodesRepo.js", () => ({ getProviderNodes: () => [] }));

const db = new DatabaseSync(":memory:");
afterAll(() => db.close());
db.exec(`
  CREATE TABLE apiKeys(id TEXT, name TEXT, key TEXT, createdAt TEXT);
  INSERT INTO apiKeys VALUES ('a','Team','secret-key-one','1'), ('b','Team','secret-key-two','2'), ('c','Idle','unused','3');
  CREATE TABLE usageDaily(dateKey TEXT PRIMARY KEY, data TEXT);
  CREATE TABLE usageHistory(id INTEGER PRIMARY KEY, apiKey TEXT, timestamp TEXT, model TEXT,
    provider TEXT, connectionId TEXT, endpoint TEXT, promptTokens INTEGER, completionTokens INTEGER,
    cost REAL, tokens TEXT, status TEXT);
`);
const now = new Date().toISOString();
const insert = db.prepare(`INSERT INTO usageHistory VALUES
  (NULL, ?, ?, ?, 'provider', 'conn', '/chat', 10, 2, 0.25, '{"prompt_tokens":10,"completion_tokens":2}', 'ok')`);
insert.run("secret-key-one", now, "first");
insert.run("secret-key-one", now, "second");
insert.run("secret-key-one", "2000-01-01T00:00:00.000Z", "old");
insert.run("secret-key-two", now, "other");
insert.run(null, now, "local");
// A rejected combo attempt remains history, not an extra billable request.
db.prepare("INSERT INTO usageHistory (apiKey, timestamp, model, provider, status) VALUES (?, ?, ?, ?, ?)")
  .run("secret-key-one", now, "failed", "provider", "error:503");
const today = now.slice(0, 10);
db.prepare("INSERT INTO usageDaily VALUES (?, ?)").run(today, JSON.stringify({
  byProvider: { provider: { requests: 4 } },
  byApiKey: {
    "secret-key-one|first|provider": { apiKey: "secret-key-one", rawModel: "first", provider: "provider", requests: 2 },
    "secret-key-two|other|provider": { apiKey: "secret-key-two", rawModel: "other", provider: "provider", requests: 1 },
  },
}));

function expectNoFullKey(data) {
  for (const key of ["secret-key-one", "secret-key-two", "unused"]) {
    expect(JSON.stringify(data)).not.toContain(key);
  }
}

const request = (query) => new Request("http://localhost/?" + query);

it("aggregates across models and keeps unused and same-name keys distinct", async () => {
  const data = await (await keys(request(""))).json();
  expect(data.period).toBe("7d");
  expect(data.keys).toEqual([
    { keyId: "a", keyName: "Team", requests: 2, promptTokens: 20, completionTokens: 4, cost: 0.5, lastUsed: now },
    expect.objectContaining({ keyId: "b", requests: 1 }),
    expect.objectContaining({ keyId: "c", requests: 0, cost: 0, lastUsed: null }),
  ]);
  expectNoFullKey(data);
});

it.each(["today", "24h", "7d", "30d", "60d", "all"])("scopes summary and stats for %s", async period => {
  const req = request("keyId=a&period=" + period);
  const summary = await (await keys(req)).json();
  const data = await (await stats(req)).json();
  expect(summary.keys).toHaveLength(1);
  expect(data.totalRequests).toBe(period === "all" ? 3 : 2);
  expect(data.totalCost).toBe(summary.keys[0].cost);
  expect(data.last10Minutes.reduce((n, row) => n + row.requests, 0)).toBe(2);
  expect(data.recentRequests.length).toBeGreaterThan(0);
  expectNoFullKey(summary);
  expectNoFullKey(data);
  expect(JSON.stringify(data)).not.toMatch(/other|local|failed/);
});

it.each(["24h", "7d", "all"])("preserves unfiltered totals without exposing keys for %s", async period => {
  const data = await (await stats(request("period=" + period))).json();
  expect(data.totalRequests).toBe(4);
  expect(Object.keys(data.byApiKey).filter(key => key.startsWith("key_"))).not.toHaveLength(0);
  expectNoFullKey(data);
});

it.each(["keyId=", "keyId=a&keyId=b", "period=invalid", "keyId=missing"])("rejects %s", async query => {
  for (const handler of [keys, stats]) {
    expect((await handler(request(query))).status).toBe(query === "keyId=missing" ? 404 : 400);
  }
});
