import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "./jsonCol.js";

// Synchronous kv helpers that run on a caller-provided adapter/transaction
// handle (db.transaction callbacks may not await). The async makeKv methods
// delegate to these.
export function kvGetTx(db, scope, key, fallback = null) {
  const row = db.get(`SELECT value FROM kv WHERE scope = ? AND key = ?`, [scope, key]);
  return row ? parseJson(row.value, fallback) : fallback;
}

export function kvListTx(db, scope) {
  const rows = db.all(`SELECT key, value FROM kv WHERE scope = ?`, [scope]);
  const out = {};
  for (const r of rows) out[r.key] = parseJson(r.value);
  return out;
}

export function kvSetTx(db, scope, key, value) {
  db.run(
    `INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
    [scope, key, stringifyJson(value)],
  );
}

export function kvDeleteTx(db, scope, key) {
  db.run(`DELETE FROM kv WHERE scope = ? AND key = ?`, [scope, key]);
}

export function makeExpiringKeys(scope) {
  const store = makeKv(scope);
  return {
    get: store.get,
    async addOnce(key, expiresAt, { consumeKey = null, durable = false } = {}) {
      const db = await getAdapter();
      const added = db.transaction(() => {
        const now = Date.now();
        if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return false;

        // Take the write lock before checking the prerequisite and claiming the new key.
        db.run(`DELETE FROM kv WHERE scope = ? AND CAST(value AS INTEGER) <= ?`, [scope, now]);
        if (consumeKey !== null && !db.get(`SELECT 1 FROM kv WHERE scope = ? AND key = ?`, [scope, consumeKey])) {
          return false;
        }
        const inserted = db.run(
          `INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO NOTHING`,
          [scope, key, String(expiresAt)]
        );
        if (inserted.changes !== 1) return false;
        if (consumeKey !== null) db.run(`DELETE FROM kv WHERE scope = ? AND key = ?`, [scope, consumeKey]);
        return true;
      });
      if (added && durable) db.flushSync?.();
      return added;
    },
  };
}

export function makeKv(scope) {
  return {
    async get(key, fallback = null) {
      const db = await getAdapter();
      return kvGetTx(db, scope, key, fallback);
    },
    async getAll() {
      const db = await getAdapter();
      return kvListTx(db, scope);
    },
    async set(key, value) {
      const db = await getAdapter();
      kvSetTx(db, scope, key, value);
    },
    async setMany(obj) {
      const db = await getAdapter();
      db.transaction(() => {
        for (const [k, v] of Object.entries(obj)) {
          kvSetTx(db, scope, k, v);
        }
      });
    },
    async remove(key) {
      const db = await getAdapter();
      kvDeleteTx(db, scope, key);
    },
    async clear() {
      const db = await getAdapter();
      db.run(`DELETE FROM kv WHERE scope = ?`, [scope]);
    },
  };
}
