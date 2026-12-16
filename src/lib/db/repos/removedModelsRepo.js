import { getAdapter } from "../driver.js";
import { kvGetTx, kvSetTx, kvDeleteTx } from "../helpers/kvStore.js";
import { bumpModelGenerationTx } from "./modelGenerationsRepo.js";

const SCOPE = "removedModels";

// Tombstones: models the sweep/import/user removed, keyed by storage alias.
// The auto-import skips these ids so a removed model never resurrects.
// Value: Array<{ id, type, reason: "discontinued"|"not_in_plan"|"user", at }>

function normalizeEntry(e) {
  return {
    id: e.id,
    type: e.type || "llm",
    reason: e.reason || "discontinued",
    at: e.at || new Date().toISOString(),
  };
}

export function getRemovedModelsTx(db, alias) {
  const rows = kvGetTx(db, SCOPE, alias, []);
  return Array.isArray(rows) ? rows : [];
}

export function addRemovedModelsTx(db, alias, entries) {
  const incoming = (entries || []).filter((e) => e?.id).map(normalizeEntry);
  if (incoming.length === 0) return getRemovedModelsTx(db, alias);
  const current = getRemovedModelsTx(db, alias);
  const byKey = new Map(current.map((r) => [`${r.id}\0${r.type || "llm"}`, r]));
  for (const entry of incoming) {
    byKey.set(`${entry.id}\0${entry.type}`, entry);
  }
  const next = [...byKey.values()];
  kvSetTx(db, SCOPE, alias, next);
  for (const entry of incoming) bumpModelGenerationTx(db, alias, entry.id);
  return next;
}

export function clearRemovedModelsTx(db, alias, ids) {
  const current = getRemovedModelsTx(db, alias);
  if (current.length === 0) return [];
  if (ids === null || ids === undefined) {
    kvDeleteTx(db, SCOPE, alias);
    for (const row of current) bumpModelGenerationTx(db, alias, row.id);
    return [];
  }
  const removeSet = new Set(ids);
  const removed = current.filter((r) => removeSet.has(r.id));
  if (removed.length === 0) return current;
  const next = current.filter((r) => !removeSet.has(r.id));
  if (next.length === 0) kvDeleteTx(db, SCOPE, alias);
  else kvSetTx(db, SCOPE, alias, next);
  for (const row of removed) bumpModelGenerationTx(db, alias, row.id);
  return next;
}

export async function getRemovedModels(alias) {
  const db = await getAdapter();
  return getRemovedModelsTx(db, alias);
}

export async function addRemovedModels(alias, entries) {
  const db = await getAdapter();
  let out = [];
  db.transaction(() => { out = addRemovedModelsTx(db, alias, entries); });
  return out;
}

export async function clearRemovedModels(alias, ids = null) {
  const db = await getAdapter();
  let out = [];
  db.transaction(() => { out = clearRemovedModelsTx(db, alias, ids); });
  return out;
}
