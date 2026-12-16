import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { makeKv, kvGetTx, kvListTx, kvDeleteTx } from "../helpers/kvStore.js";
import { bumpModelGenerationTx } from "./modelGenerationsRepo.js";

const aliasKv = makeKv("modelAliases");
const customKv = makeKv("customModels");
const mitmKv = makeKv("mitmAlias");

// modelAliases: key=alias, value=modelString
export async function getModelAliases() {
  return await aliasKv.getAll();
}

export async function setModelAlias(alias, model) {
  await aliasKv.set(alias, model);
}

export async function deleteModelAlias(alias) {
  await aliasKv.remove(alias);
}

// customModels: key=`${providerAlias}|${id}|${type}`, value=full model object
function customKey(providerAlias, id, type) {
  return `${providerAlias}|${id}|${type}`;
}

export async function getCustomModels() {
  const all = await customKv.getAll();
  return Object.values(all);
}

export function getCustomModel(providerAlias, id, type = "llm") {
  return customKv.get(customKey(providerAlias, id, type));
}

export function getCustomModelTx(db, providerAlias, id, type = "llm") {
  return kvGetTx(db, "customModels", customKey(providerAlias, id, type));
}

export function deleteCustomModelTx(db, { providerAlias, id, type = "llm" }) {
  kvDeleteTx(db, "customModels", customKey(providerAlias, id, type));
  bumpModelGenerationTx(db, providerAlias, id);
}

// True when any custom record (any type) exists for (alias, id).
export function hasAnyCustomModelTx(db, providerAlias, id) {
  const prefix = `${providerAlias}|${id}|`;
  const row = db.get(
    `SELECT key FROM kv WHERE scope = 'customModels' AND substr(key, 1, ?) = ? LIMIT 1`,
    [prefix.length, prefix],
  );
  return !!row;
}

// True when a custom record with the same id but a DIFFERENT type still
// exists (custom identity is (alias, id, type)). Prefix match via substr
// equality — ids may contain LIKE wildcards (%/_).
export function hasCustomModelOfOtherTypeTx(db, providerAlias, id, exceptType) {
  const prefix = `${providerAlias}|${id}|`;
  const rows = db.all(
    `SELECT key FROM kv WHERE scope = 'customModels' AND substr(key, 1, ?) = ?`,
    [prefix.length, prefix],
  );
  return rows.some((r) => r.key.slice(prefix.length) !== exceptType);
}

export function getModelAliasesTx(db) {
  return kvListTx(db, "modelAliases");
}

export function deleteModelAliasesTx(db, names) {
  for (const name of names || []) {
    kvDeleteTx(db, "modelAliases", name);
  }
}

// Atomic upsert inside transaction to prevent duplicate races.
// Re-adding an existing model updates caps/name/transport without resetting omitted fields.
export function addCustomModelTx(db, { providerAlias, id, type = "llm", name, caps, transport, upstreamModelId }) {
  const k = customKey(providerAlias, id, type);
  const cleanUpstream = typeof upstreamModelId === "string" && upstreamModelId.trim()
    ? upstreamModelId.trim()
    : null;
  let added = false;
  // Every presence mutation bumps the generation — including an identical
  // same-id re-import, which the sweep's revalidation relies on.
  bumpModelGenerationTx(db, providerAlias, id);
  const row = db.get(`SELECT value FROM kv WHERE scope = 'customModels' AND key = ?`, [k]);
  if (row) {
    const prev = parseJson(row.value) || {};
    const next = {
      ...prev,
      ...(name ? { name } : {}),
      ...(caps ? { caps } : {}),
      ...(transport ? { transport } : {}),
      ...(cleanUpstream ? { upstreamModelId: cleanUpstream } : {}),
    };
    db.run(`UPDATE kv SET value = ? WHERE scope = 'customModels' AND key = ?`, [stringifyJson(next), k]);
    return added;
  }
  const value = stringifyJson({
    providerAlias,
    id,
    type,
    name: name || id,
    ...(caps ? { caps } : {}),
    ...(transport ? { transport } : {}),
    ...(cleanUpstream ? { upstreamModelId: cleanUpstream } : {}),
  });
  db.run(`INSERT INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, value]);
  added = true;
  return added;
}

export async function addCustomModel(args) {
  const db = await getAdapter();
  let added = false;
  db.transaction(() => { added = addCustomModelTx(db, args); });
  return added;
}

export async function deleteCustomModel({ providerAlias, id, type = "llm" }) {
  const db = await getAdapter();
  db.transaction(() => { deleteCustomModelTx(db, { providerAlias, id, type }); });
}

// mitmAlias: key=toolName, value=mappings object
export async function getMitmAlias(toolName) {
  if (toolName) {
    const v = await mitmKv.get(toolName);
    return v || {};
  }
  return await mitmKv.getAll();
}

export async function setMitmAliasAll(toolName, mappings) {
  await mitmKv.set(toolName, mappings || {});
}
