// v0.6.1 per-key usage limits + expiry, against a real SQLite store so the
// period aggregation (SUM over usageHistory) is the production query.
//
// What this pins:
//   • an expired key answers 401 key_expired, an over-budget key 429
//     quota_exceeded, both with x-should-retry: false;
//   • the limit gate runs before the allow-list gate, and applies to restricted
//     AND unrestricted keys alike;
//   • period scoping: a daily limit ignores yesterday's spend, while
//     reset: "never" counts everything;
//   • the ceiling is SOFT by construction — the gate is read-then-act with no
//     reservation, so concurrent requests that pass the check together all get
//     through. The test asserts that property instead of pretending a hard cap.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;
const now = new Date("2026-12-11T12:00:00.000Z");

const sourceOf = (relative) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

async function boot() {
  delete global._dbAdapter;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  return { db };
}

const req = (key) => new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { Authorization: `Bearer ${key}` },
});

async function insertUsage(key, rows) {
  const { getAdapter } = await import("@/lib/db/driver.js");
  const adapter = await getAdapter();
  for (const [timestamp, cost, tokens] of rows) {
    adapter.run(
      `INSERT INTO usageHistory(timestamp, provider, model, apiKey, cost, status, promptTokens, completionTokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [timestamp, "claude", "claude-opus-4-7", key, cost, "ok", tokens, 0],
    );
  }
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-v061-limits-"));
  process.env.DATA_DIR = tempDir;
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch { /* sql.js adapter */ }
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("v0.6.1 key limits and expiry", () => {
  it("answers 401 key_expired for an expired key, restricted or not", async () => {
    const { db } = await boot();
    const keyAccess = await import("@/sse/services/keyAccess.js");

    const open = await db.createApiKey("Expired open", "machine-1", { expiresAt: "2026-12-01T00:00:00.000Z" });
    const created = await db.createApiKey("Expired scoped", "machine-1", { expiresAt: "2026-12-01T00:00:00.000Z" });
    // createApiKey always starts unrestricted (fork rule); restrictions are set by update.
    const scoped = await db.updateApiKey(created.id, { access: { restricted: true, allow: ["Mine"] } });

    for (const record of [open, scoped]) {
      const denied = await keyAccess.checkKeyLimits(record, now);
      expect(denied.status).toBe(401);
      expect(denied.headers.get("x-should-retry")).toBe("false");
      const body = await denied.json();
      expect(body.error.code).toBe("key_expired");
      expect(body.error.type).toBe("authentication_error");

      // The same denial reaches the /v1 gates, ahead of the allow list.
      const ctx = await keyAccess.getKeyAccessContext(req(record.key), now);
      const gate = await keyAccess.enforceKeyAccess(ctx, "anything");
      expect(gate.status).toBe(401);
    }
  });

  it("answers 429 quota_exceeded once period spend reaches the limit, for restricted and unrestricted keys", async () => {
    const { db } = await boot();
    const keyAccess = await import("@/sse/services/keyAccess.js");

    const open = await db.createApiKey("Over open", "machine-1", { limit: { type: "usd", value: 1, reset: "daily" } });
    const createdScoped = await db.createApiKey("Over scoped", "machine-1", { limit: { type: "usd", value: 1, reset: "daily" } });
    const scoped = await db.updateApiKey(createdScoped.id, { access: { restricted: true, allow: ["Mine"] } });
    await insertUsage(open.key, [["2026-12-11T09:00:00.000Z", 0.75, 100]]);
    await insertUsage(scoped.key, [["2026-12-11T09:30:00.000Z", 1.25, 100]]);

    const underBudget = await keyAccess.checkKeyLimits(open, now);
    expect(underBudget).toBeNull();

    const denied = await keyAccess.checkKeyLimits(scoped, now);
    expect(denied.status).toBe(429);
    expect(denied.headers.get("x-should-retry")).toBe("false");
    expect(denied.headers.get("retry-after")).toBeTruthy();
    const body = await denied.json();
    expect(body.error.code).toBe("quota_exceeded");
    expect(body.error.type).toBe("rate_limit_error");
    expect(body.error.message).toContain("daily limit");

    // Restricted key over budget: quota wins over the allow list.
    const ctx = await keyAccess.getKeyAccessContext(req(scoped.key), now);
    expect(ctx.restricted).toBe(true);
    expect(ctx.denied?.status).toBe(429);
    expect((await keyAccess.enforceKeyAccess(ctx, "Mine")).status).toBe(429);
    // Unrestricted key under budget stays unrestricted (no context at all).
    expect(await keyAccess.getKeyAccessContext(req(open.key), now)).toBeNull();
  });

  it("scopes the counter to the period: daily ignores yesterday, never counts everything", async () => {
    const { db } = await boot();
    const keyAccess = await import("@/sse/services/keyAccess.js");

    const daily = await db.createApiKey("Daily", "machine-1", { limit: { type: "usd", value: 1, reset: "daily" } });
    const never = await db.createApiKey("Never", "machine-1", { limit: { type: "usd", value: 1, reset: "never" } });
    // Same key name prefix on purpose: the counter must key on the key itself.
    await insertUsage(daily.key, [["2026-12-10T09:00:00.000Z", 5, 100]]);
    await insertUsage(never.key, [["2026-12-10T09:00:00.000Z", 5, 100]]);

    expect(await keyAccess.checkKeyLimits(daily, now)).toBeNull();
    expect((await keyAccess.checkKeyLimits(never, now)).status).toBe(429);
  });

  it("counts tokens for a token limit and treats zero/absent limits as unlimited", async () => {
    const { db } = await boot();
    const keyAccess = await import("@/sse/services/keyAccess.js");

    const tokenKey = await db.createApiKey("Tokens", "machine-1", { limit: { type: "tokens", value: 1000, reset: "never" } });
    const plain = await db.createApiKey("Plain", "machine-1");
    await insertUsage(tokenKey.key, [["2026-12-11T09:00:00.000Z", 99, 1200]]);

    const denied = await keyAccess.checkKeyLimits(tokenKey, now);
    expect(denied.status).toBe(429);
    expect((await denied.json()).error.message).toContain("tokens");
    expect(await keyAccess.checkKeyLimits(plain, now)).toBeNull();
    expect(plain.limit).toBeNull();
  });

  it("keeps the ceiling soft: concurrent checks at the boundary all pass (no reservation)", async () => {
    const { db } = await boot();
    const keyAccess = await import("@/sse/services/keyAccess.js");

    const key = await db.createApiKey("Boundary", "machine-1", { limit: { type: "usd", value: 1, reset: "daily" } });
    await insertUsage(key.key, [["2026-12-11T11:59:00.000Z", 0.99, 10]]);

    const results = await Promise.all(Array.from({ length: 12 }, () => keyAccess.checkKeyLimits(key, now)));
    expect(results.every((r) => r === null)).toBe(true);

    // Structural proof that no counter is reserved or decremented: the period
    // usage is a SUM over the history written after the request completes.
    const repo = sourceOf("../../src/lib/db/repos/apiKeysRepo.js");
    expect(repo).toContain("SELECT COALESCE(SUM(cost), 0) AS cost, COALESCE(SUM(promptTokens + completionTokens), 0) AS tokens");
    expect(repo).not.toContain("UPDATE apiKeys SET limitValue");

    // And it does block as soon as the recorded spend crosses the line.
    await insertUsage(key.key, [["2026-12-11T12:00:30.000Z", 0.01, 1]]);
    expect((await keyAccess.checkKeyLimits(key, now)).status).toBe(429);
  });
});
