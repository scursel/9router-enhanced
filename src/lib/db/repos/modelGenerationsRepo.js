import { parseJson } from "../helpers/jsonCol.js";
import { kvSetTx } from "../helpers/kvStore.js";

const SCOPE = "modelGenerations";

function generationKey(alias, id) {
  return `${alias}/${id}`;
}

/**
 * Current generation counter for (alias, modelId); 0 when never mutated.
 * The sweep snapshots this before probing; apply revalidates against it so
 * a model re-imported/re-enabled mid-sweep is never acted on.
 */
export function getModelGenerationTx(db, alias, id) {
  const row = db.get(`SELECT value FROM kv WHERE scope = ? AND key = ?`, [SCOPE, generationKey(alias, id)]);
  const v = row ? parseJson(row.value, 0) : 0;
  return Number.isInteger(v) && v >= 0 ? v : 0;
}

/** Increment the generation counter. Call inside the mutation's transaction. */
export function bumpModelGenerationTx(db, alias, id) {
  const next = getModelGenerationTx(db, alias, id) + 1;
  kvSetTx(db, SCOPE, generationKey(alias, id), next);
  return next;
}

/** Snapshot every generation for an alias as { [modelId]: generation }. */
export function getAllModelGenerationsTx(db, alias) {
  const prefix = `${alias}/`;
  const rows = db.all(`SELECT key, value FROM kv WHERE scope = ? AND key LIKE ?`, [SCOPE, `${prefix}%`]);
  const out = {};
  for (const r of rows) {
    if (!r.key.startsWith(prefix)) continue;
    const v = parseJson(r.value, 0);
    out[r.key.slice(prefix.length)] = Number.isInteger(v) && v >= 0 ? v : 0;
  }
  return out;
}
