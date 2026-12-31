// Public API barrel — all DB functions
import { getAdapter } from "./driver.js";
import { retainLegacyOidcIssuer, rotateRestoredPasswordSessions, withoutPasswordInputs } from "./repos/settingsRepo.js";
import { stringifyJson, parseJson } from "./helpers/jsonCol.js";
import { keyAccessFromColumns, keyAccessToColumns, validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { limitFromColumns, limitToColumns } from "./repos/apiKeysRepo.js";
import { validateKeyLimitInput } from "@/shared/utils/keyLimits.js";

// Settings
export {
  getSettings, updateSettings, isCloudEnabled, getCloudUrl, exportSettings,
} from "./repos/settingsRepo.js";

// Provider connections
export {
  getProviderConnections, getProviderConnectionById,
  createProviderConnection, updateProviderConnection,
  deleteProviderConnection, deleteProviderConnectionsByProvider,
  reorderProviderConnections, cleanupProviderConnections,
} from "./repos/connectionsRepo.js";

// Provider nodes
export {
  getProviderNodes, getProviderNodeById, getProviderNodePrefixTx,
  createProviderNode, updateProviderNode, deleteProviderNode,
} from "./repos/nodesRepo.js";

// Proxy pools
export {
  getProxyPools, getProxyPoolById,
  createProxyPool, updateProxyPool, deleteProxyPool,
} from "./repos/proxyPoolsRepo.js";

// API keys
export {
  getApiKeys, getApiKeyById, getApiKeyByKey, createApiKey, updateApiKey, deleteApiKey, validateApiKey, getApiKeyPeriodUsage,
} from "./repos/apiKeysRepo.js";

// Combos
export {
  getCombos, getComboById, getComboByName,
  createCombo, updateCombo, deleteCombo, removeModelFromCombos, removeModelFromCombosTx,
} from "./repos/combosRepo.js";

// Aliases (model + custom + mitm)
export {
  getModelAliases, setModelAlias, deleteModelAlias,
  getCustomModels, addCustomModel, deleteCustomModel,
  getMitmAlias, setMitmAliasAll,
  getCustomModelTx, deleteCustomModelTx, getModelAliasesTx, deleteModelAliasesTx,
  hasCustomModelOfOtherTypeTx, hasAnyCustomModelTx, addCustomModelTx,
} from "./repos/aliasRepo.js";

// Removed-model tombstones, health suspects, provider leases, generations
export {
  getRemovedModels, addRemovedModels, clearRemovedModels,
  addRemovedModelsTx, getRemovedModelsTx, clearRemovedModelsTx,
} from "./repos/removedModelsRepo.js";
export {
  getSuspects, setSuspects, getSuspectsTx, setSuspectsTx,
} from "./repos/modelHealthSuspectsRepo.js";
export {
  getReviewEntries, setReviewEntries, getReviewEntriesTx, setReviewEntriesTx, getAllReviewEntries,
} from "./repos/modelHealthReviewRepo.js";
export {
  acquireProviderLease, renewProviderLease, releaseProviderLease, isLeaseHeldTx,
} from "./repos/providerLeaseRepo.js";
export {
  getModelGenerationTx, bumpModelGenerationTx, getAllModelGenerationsTx,
} from "./repos/modelGenerationsRepo.js";

// Measured model facts (context window, reasoning) per provider+model
export { getModelMeta, getModelMetaFor, setModelMeta, setModelMetaTx, clearModelMetaContext } from "./repos/modelMetaRepo.js";

// Pricing
export {
  getPricing, getPricingForModel, updatePricing, resetPricing, resetAllPricing,
} from "./repos/pricingRepo.js";

// Disabled models
export {
  getDisabledModels, getDisabledByProvider, disableModels, enableModels, enableModelsTx,
  disableModelsTx, getDisabledTx,
} from "./repos/disabledModelsRepo.js";

// Usage
export {
  statsEmitter, trackPendingRequest, getActiveRequests, getActiveProviders,
  saveRequestUsage, getUsageHistory, getUsageStats, getKeyUsage, getChartData,
  appendRequestLog, getRecentLogs,
  drainPendingUsage, applyUsageRetention, getUsageRetentionDays,
} from "./repos/usageRepo.js";

// Request details
export {
  saveRequestDetail, getRequestDetails, getRequestDetailById, getDistinctProviders,
  flushRequestDetailsNow,
} from "./repos/requestDetailsRepo.js";

// Export/import full DB
export async function exportDb() {
  const db = await getAdapter();
  const { exportSettings } = await import("./repos/settingsRepo.js");

  const out = {
    settings: await exportSettings(),
    providerConnections: db.all(`SELECT * FROM providerConnections`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, provider: r.provider, authType: r.authType, name: r.name, email: r.email, priority: r.priority, isActive: r.isActive === 1, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    providerNodes: db.all(`SELECT * FROM providerNodes`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, type: r.type, name: r.name, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    proxyPools: db.all(`SELECT * FROM proxyPools`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, isActive: r.isActive === 1, testStatus: r.testStatus, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    apiKeys: db.all(`SELECT * FROM apiKeys`).map((r) => ({
      id: r.id, key: r.key, name: r.name, note: r.note || null, machineId: r.machineId,
      isActive: r.isActive === 1, createdAt: r.createdAt,
      access: keyAccessFromColumns(r.accessRestricted, r.accessAllow),
      // Serialized exactly like the keys API (repo helper), so a backup round
      // trip cannot drop a limit or an expiry the dashboard shows.
      limit: limitFromColumns(r),
      expiresAt: r.expiresAt || null,
    })),
    combos: db.all(`SELECT * FROM combos`).map((r) => ({ id: r.id, name: r.name, kind: r.kind, models: parseJson(r.models, []), createdAt: r.createdAt, updatedAt: r.updatedAt })),
    modelAliases: {},
    customModels: [],
    mitmAlias: {},
    pricing: {},
    disabledModels: {},
    removedModels: {},
  };

  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'modelAliases'`)) out.modelAliases[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'customModels'`)) out.customModels.push(parseJson(r.value));
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'mitmAlias'`)) out.mitmAlias[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'pricing'`)) out.pricing[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'disabledModels'`)) out.disabledModels[r.key] = parseJson(r.value, []);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'removedModels'`)) out.removedModels[r.key] = parseJson(r.value, []);

  return out;
}

export async function importDb(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid database payload");
  }
  const db = await getAdapter();

  const passwordChanged = db.transaction(() => {
    const changed = rotateRestoredPasswordSessions(db, payload.settings);
    retainLegacyOidcIssuer(db, payload.settings?.oidcIssuerUrl);
    // Wipe all tables (keep _meta). kv scope list must mirror exportDb's
    // scopes exactly — including disabledModels (T1.4 M-4), so an import is a
    // true full replace and stale rows never survive an old-scope wipe.
    db.run(`DELETE FROM settings`);
    db.run(`DELETE FROM providerConnections`);
    db.run(`DELETE FROM providerNodes`);
    db.run(`DELETE FROM proxyPools`);
    db.run(`DELETE FROM apiKeys`);
    db.run(`DELETE FROM combos`);
    // Replay data belongs to the replaced connections and keys; exportDb omits it.
    db.run(`DELETE FROM thinkingCache`);
    db.run(`DELETE FROM kv WHERE scope IN ('modelAliases', 'customModels', 'mitmAlias', 'pricing', 'providerModels', 'disabledModels', 'removedModels', 'modelHealthSuspects', 'modelHealthReview', 'providerLeases', 'modelGenerations')`);

    // Settings
    if (payload.settings) {
      db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, [stringifyJson(withoutPasswordInputs(payload.settings))]);
    }

    for (const c of payload.providerConnections || []) {
      const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
      db.run(
        `INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, provider, authType || "oauth", name || null, email || null, priority || null, isActive === false ? 0 : 1, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const n of payload.providerNodes || []) {
      const { id, type, name, createdAt, updatedAt, ...rest } = n;
      db.run(
        `INSERT OR REPLACE INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, type || null, name || null, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const p of payload.proxyPools || []) {
      const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
      db.run(
        `INSERT OR REPLACE INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const k of payload.apiKeys || []) {
      // Per-key access: a backup without `access` (older version) restores
      // unrestricted, exactly as before; a malformed `access` is refused.
      let access = KEY_ACCESS_UNRESTRICTED;
      if (k.access !== undefined) {
        const checked = validateKeyAccessInput(k.access);
        if (!checked.ok) throw new Error(`apiKeys ${k.id}: ${checked.error}`);
        access = checked.value;
      }
      const cols = keyAccessToColumns(access);
      // Same rule for limit/expiry, validated by the helper the keys API uses:
      // a backup written before these fields existed restores them as "no
      // limit, no expiry" (undefined is not passed in), and a malformed value
      // is refused so an import never silently drops a restriction.
      const limits = validateKeyLimitInput({ limit: k.limit, expiresAt: k.expiresAt });
      if (!limits.ok) throw new Error(`apiKeys ${k.id}: ${limits.error}`);
      const limitColumns = limitToColumns(limits.value.limit);
      db.run(
        `INSERT OR REPLACE INTO apiKeys(id, key, name, note, machineId, isActive, createdAt, accessRestricted, accessAllow, limitType, limitValue, limitReset, expiresAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [k.id, k.key, k.name || null, k.note || null, k.machineId || null, k.isActive === false ? 0 : 1, k.createdAt || new Date().toISOString(), cols.accessRestricted, cols.accessAllow, ...limitColumns, limits.value.expiresAt ?? null]
      );
    }
    for (const c of payload.combos || []) {
      db.run(
        `INSERT OR REPLACE INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [c.id, c.name, c.kind || null, stringifyJson(c.models || []), c.createdAt || new Date().toISOString(), c.updatedAt || new Date().toISOString()]
      );
    }
    for (const [a, m] of Object.entries(payload.modelAliases || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelAliases', ?, ?)`, [a, stringifyJson(m)]);
    }
    for (const m of payload.customModels || []) {
      const k = `${m.providerAlias}|${m.id}|${m.type || "llm"}`;
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, stringifyJson(m)]);
    }
    for (const [tool, mappings] of Object.entries(payload.mitmAlias || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('mitmAlias', ?, ?)`, [tool, stringifyJson(mappings || {})]);
    }
    for (const [provider, models] of Object.entries(payload.pricing || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('pricing', ?, ?)`, [provider, stringifyJson(models || {})]);
    }
    // Backups predating this field simply have no disabledModels → nothing
    // restored (the wipe above still replaced scope semantics consistently).
    for (const [providerAlias, ids] of Object.entries(payload.disabledModels || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('disabledModels', ?, ?)`, [providerAlias, stringifyJson(Array.isArray(ids) ? ids : [])]);
    }
    // Removed-model tombstones travel with backups; suspects/leases/
    // generations are wiped above and never exported.
    for (const [providerAlias, entries] of Object.entries(payload.removedModels || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('removedModels', ?, ?)`, [providerAlias, stringifyJson(Array.isArray(entries) ? entries : [])]);
    }
    return changed;
  });
  if (passwordChanged) db.flushSync?.();

  return await exportDb();
}

// Driver helpers (closeAdapter checkpoints the WAL on an orderly shutdown)
export { getAdapter, getAdapterSync, closeAdapter } from "./driver.js";

// Eager init helper (optional)
export async function initDb() {
  await getAdapter();
}
