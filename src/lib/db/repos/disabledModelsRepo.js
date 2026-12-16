import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { bumpModelGenerationTx } from "./modelGenerationsRepo.js";

const SCOPE = "disabledModels";

export async function getDisabledModels() {
  const db = await getAdapter();
  const rows = db.all(`SELECT key, value FROM kv WHERE scope = ?`, [SCOPE]);
  const out = {};
  for (const r of rows) out[r.key] = parseJson(r.value, []);
  return out;
}

export async function getDisabledByProvider(providerAlias) {
  const db = await getAdapter();
  const row = db.get(`SELECT value FROM kv WHERE scope = ? AND key = ?`, [SCOPE, providerAlias]);
  return row ? (parseJson(row.value, []) || []) : [];
}

export function getDisabledTx(db, alias) {
  const row = db.get(`SELECT value FROM kv WHERE scope = ? AND key = ?`, [SCOPE, alias]);
  return row ? (parseJson(row.value, []) || []) : [];
}

export function disableModelsTx(db, alias, ids) {
  if (!alias || !Array.isArray(ids) || ids.length === 0) return getDisabledTx(db, alias);
  const current = getDisabledTx(db, alias);
  const merged = [...new Set([...current, ...ids])];
  db.run(
    `INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
    [SCOPE, alias, stringifyJson(merged)],
  );
  for (const id of ids) bumpModelGenerationTx(db, alias, id);
  return merged;
}

// Atomic read-merge-write inside a transaction (no JS yield mid-transaction).
export async function disableModels(providerAlias, ids) {
  if (!providerAlias || !Array.isArray(ids)) return;
  const db = await getAdapter();
  db.transaction(() => { disableModelsTx(db, providerAlias, ids); });
}

export function enableModelsTx(db, providerAlias, ids) {
  const current = getDisabledTx(db, providerAlias);
  if (!Array.isArray(ids) || ids.length === 0) {
    db.run(`DELETE FROM kv WHERE scope = ? AND key = ?`, [SCOPE, providerAlias]);
    for (const id of current) bumpModelGenerationTx(db, providerAlias, id);
    return;
  }
  const removeSet = new Set(ids);
  const next = current.filter((id) => !removeSet.has(id));
  if (next.length === 0) {
    db.run(`DELETE FROM kv WHERE scope = ? AND key = ?`, [SCOPE, providerAlias]);
  } else {
    db.run(
      `INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
      [SCOPE, providerAlias, stringifyJson(next)],
    );
  }
  for (const id of ids) bumpModelGenerationTx(db, providerAlias, id);
}

export async function enableModels(providerAlias, ids) {
  if (!providerAlias) return;
  const db = await getAdapter();
  db.transaction(() => { enableModelsTx(db, providerAlias, ids); });
}
