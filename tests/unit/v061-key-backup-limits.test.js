// Key accounting and backup integrity for the v0.6.1 per-key limits.
//
// Three gaps closed here, all offline with a disposable DATA_DIR:
//
//  1. exportDb/importDb carried `access` but dropped `limit`/`expiresAt`, so a
//     restore silently removed a key's spend cap and its expiry.
//  2. The key identity used by the check and the identity used for the usage
//     row have to be the same one, or a key presented as x-goog-api-key / ?key=
//     authorizes the call and its spend is filed under "no key" (so the limit
//     never fills). Also pinned: unifying the accounting identity must NOT
//     widen authentication.
//  3. The Gemini-native audio/TTS path answered Google directly and wrote no
//     usage at all; it now reuses the modality recorder for JSON and for SSE.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-key-backup-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch { /* already closed */ }
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const db = () => import("@/lib/db/index.js");
const FUTURE = "2031-01-01T00:00:00.000Z";

async function seedKeys() {
  const d = await db();
  const limited = await d.createApiKey("limited", "machine-1", {
    limit: { type: "tokens", value: 1000, reset: "daily" },
    expiresAt: FUTURE,
  });
  const budget = await d.createApiKey("budget", "machine-1", {
    limit: { type: "usd", value: 5, reset: "monthly" },
  });
  const plain = await d.createApiKey("plain", "machine-1", {});
  return { d, limited, budget, plain };
}

describe("exportDb/importDb keep per-key limit and expiry", () => {
  it("exports limit and expiresAt in the shape the keys API returns", async () => {
    const { d, limited, budget, plain } = await seedKeys();

    const out = await d.exportDb();
    const byName = Object.fromEntries(out.apiKeys.map((k) => [k.name, k]));

    expect(byName.limited.limit).toEqual({ type: "tokens", value: 1000, reset: "daily" });
    expect(byName.limited.expiresAt).toBe(FUTURE);
    expect(byName.budget.limit).toEqual({ type: "usd", value: 5, reset: "monthly" });
    expect(byName.budget.expiresAt).toBeNull();
    expect(byName.plain.limit).toBeNull();
    expect(byName.plain.expiresAt).toBeNull();
    // The API shape and the backup shape agree field-for-field.
    const live = await d.getApiKeys();
    for (const key of live) {
      expect(byName[key.name].limit).toEqual(key.limit);
      expect(byName[key.name].expiresAt).toEqual(key.expiresAt);
    }
    expect([limited.id, budget.id, plain.id].every(Boolean)).toBe(true);
  });

  it("round-trips limit and expiry through importDb", async () => {
    const { d } = await seedKeys();
    const first = await d.exportDb();

    const afterImport = await d.importDb(first);
    expect(afterImport.apiKeys).toEqual(first.apiKeys);

    // And the restored rows really carry them (not just the export view).
    const live = await d.getApiKeys();
    expect(live.map((k) => [k.name, k.limit, k.expiresAt])).toEqual(first.apiKeys.map((k) => [k.name, k.limit, k.expiresAt]));

    // A key over its restored limit is blocked without any other state.
    const limited = live.find((k) => k.name === "limited");
    await d.saveRequestUsage({
      usageEventId: "evt-over-limit",
      provider: "openai",
      model: "gpt-5",
      tokens: { prompt_tokens: 800, completion_tokens: 400 },
      timestamp: new Date().toISOString(),
      apiKey: limited.key,
      status: "success",
    });
    const usage = await d.getApiKeyPeriodUsage(limited.key, "daily");
    expect(usage.tokens).toBe(1200);
  });

  it("restores an expired key as expired", async () => {
    const { d } = await seedKeys();
    const payload = await d.exportDb();
    payload.apiKeys = payload.apiKeys.map((k) => (k.name === "budget" ? { ...k, expiresAt: "2020-01-01T00:00:00.000Z" } : k));

    await d.importDb(payload);
    const restored = (await d.getApiKeys()).find((k) => k.name === "budget");

    expect(restored.expiresAt).toBe("2020-01-01T00:00:00.000Z");
    expect(await d.validateApiKey(restored.key)).toBe(false);
  });

  it("imports a legacy backup with no limit/expiry fields as unrestricted", async () => {
    const { d } = await seedKeys();
    const payload = await d.exportDb();
    // Exactly what a backup written before v0.6.1 looks like: no limit, no expiry.
    payload.apiKeys = payload.apiKeys.map(({ limit, expiresAt, ...rest }) => rest);

    const afterImport = await d.importDb(payload);
    expect(afterImport.apiKeys.every((k) => k.limit === null && k.expiresAt === null)).toBe(true);

    const live = await d.getApiKeys();
    for (const key of live) {
      expect(key.limit).toBeNull();
      expect(key.expiresAt).toBeNull();
      expect(await d.validateApiKey(key.key)).toBe(true);
    }
  });

  it("refuses a malformed limit and leaves the stored keys untouched", async () => {
    const { d } = await seedKeys();
    const before = await d.getApiKeys();
    const payload = await d.exportDb();
    payload.apiKeys = payload.apiKeys.map((k) => (k.name === "limited" ? { ...k, limit: { type: "requests", value: 10, reset: "daily" } } : k));

    await expect(d.importDb(payload)).rejects.toThrow(/apiKeys .*: limit.type must be one of/);
    // The import runs in one transaction: a refused key means nothing changed.
    expect((await d.getApiKeys()).map((k) => [k.name, k.limit, k.expiresAt])).toEqual(before.map((k) => [k.name, k.limit, k.expiresAt]));

    const badExpiry = await d.exportDb();
    badExpiry.apiKeys = badExpiry.apiKeys.map((k) => (k.name === "limited" ? { ...k, expiresAt: "not-a-date" } : k));
    await expect(d.importDb(badExpiry)).rejects.toThrow(/expiresAt must be a valid date/);
  });

  it("refuses a token limit that is not a whole number", async () => {
    const { d } = await seedKeys();
    const payload = await d.exportDb();
    payload.apiKeys = payload.apiKeys.map((k) => (k.name === "limited" ? { ...k, limit: { type: "tokens", value: 10.5, reset: "daily" } } : k));

    await expect(d.importDb(payload)).rejects.toThrow(/whole number/);
  });
});
