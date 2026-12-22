// In-memory stand-in for the saved provider catalogs (kv scope `providerModels`).
//
// Tests describe what each account lists through a `modelCatalog` fixture; production
// keeps one list per provider, so rows are merged here and a row every account marks
// `unavailable` is absent, exactly as it is absent from a freshly saved list.
export function catalogsFromConnections(connections, providers) {
  const catalogs = new Map();
  for (const conn of connections || []) {
    const rows = conn?.modelCatalog?.models?.filter((row) => row.availability !== "unavailable");
    if (!rows?.length || !providers.has(conn.provider)) continue;
    const entry = catalogs.get(conn.provider) || { provider: conn.provider, models: [], syncedAt: 0 };
    for (const row of rows) if (!entry.models.some(({ id }) => id === row.id)) entry.models.push(row);
    entry.syncedAt = Math.max(entry.syncedAt, Date.parse(conn.modelCatalog.lastSuccessAt) || 0);
    catalogs.set(conn.provider, entry);
  }
  return catalogs;
}

const saved = new Map();

// Replacement for the catalog functions of connectionsRepo.js.
export function catalogRepo(getConnections) {
  const active = async () => (await getConnections()).filter((conn) => conn && conn.isActive !== false);
  return {
    getProviderConnections: async ({ provider } = {}) =>
      (await active()).filter((conn) => !provider || conn.provider === provider),
    readProviderCatalogs: async (providers) => {
      const catalogs = catalogsFromConnections(await active(), providers);
      for (const id of providers) if (saved.has(id)) catalogs.set(id, saved.get(id));
      return catalogs;
    },
    saveProviderCatalog: async (conn, entry) => { saved.set(conn.provider, entry); return true; },
    listCatalogProviders: async () => (await active()).map(({ provider }) => ({ provider })),
  };
}

// The sync pool lives on globalThis so it survives module reloads; tests need it empty,
// together with the lists saved here or in the test's own database.
export function resetCatalogPool() {
  saved.clear();
  const pool = globalThis.__routerCatalogPool;
  for (const key of ["pending", "retryAfter", "lastFailed", "syncedAt"]) pool?.[key].clear();
  globalThis._dbAdapter?.instance?.run("DELETE FROM kv WHERE scope = 'providerModels'");
}
