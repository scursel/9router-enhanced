// Fresh per-account live-catalog fetches for the model-health sweep.
//
// Automatic removal requires independent evidence that the model is
// gone: absence from the provider's LIVE model catalog on every
// eligible account. This module fetches that catalog FRESH (no stored
// connectionCatalog cache, no cross-run cache) for each account,
// reusing the existing live-discovery paths:
//
//   1. listConnectionModels (src/lib/modelSync/connectionCatalog.js) —
//      SSRF-guarded fetchPublic against the provider's models endpoint
//      when one is resolvable for the connection.
//   2. The provider models route per connection
//      (GET /api/providers/[id]/models via loopback internal headers),
//      which covers OAuth/custom-resolver providers. A route answer
//      carrying a warningCode is a static-fallback disguise for a
//      failed discovery — treated as a FAILED fetch, never as a
//      catalog.
//
// A fetch only counts as successful when it fully succeeded (HTTP 2xx,
// parsed, non-empty). Anything else fails closed: the model can never
// be auto-removed on that evidence. Catalog id lists stay in memory
// for the sweep run only and are never persisted or returned.
import { listConnectionModels, resolveModelsUrl } from "@/lib/modelSync/connectionCatalog.js";
import { internalBaseUrl, getInternalHeaders } from "@/lib/modelImport/internal.js";
import { importPrefixes } from "@/lib/modelImport/candidates.js";
import { stripProviderPrefix } from "@/shared/utils/importProviderModels.js";
import { listProbeAccounts } from "@/sse/services/auth.js";

export const CATALOG_FETCH_TIMEOUT_MS = 30000;

function rawIdOf(model) {
  const id = model?.id ?? model?.model ?? model?.name;
  return typeof id === "string" && id.trim() !== "" ? id.trim() : null;
}

// Both the raw catalog id and its prefix-stripped form are recorded, so
// absence checks work whichever form the sweep listing uses.
export function normalizeCatalogIds(models, prefixes) {
  const ids = new Set();
  for (const model of models || []) {
    const raw = rawIdOf(model);
    if (!raw) continue;
    ids.add(raw);
    const stripped = stripProviderPrefix(raw, prefixes);
    if (stripped) ids.add(stripped);
  }
  return ids;
}

async function fetchViaConnectionCatalog(connection, prefixes) {
  let url = null;
  try { url = resolveModelsUrl(connection); } catch { url = null; }
  if (!url) return null;
  const listed = await listConnectionModels(connection);
  if (listed?.error || !Array.isArray(listed?.models) || listed.models.length === 0) return null;
  return normalizeCatalogIds(listed.models, prefixes);
}

async function fetchViaModelsRoute(connection, { signal, fetchImpl }) {
  const connectionId = connection?.id;
  if (!connectionId || connectionId === "noauth") return null;
  const headers = await getInternalHeaders();
  const timeoutSignal = AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const doFetch = fetchImpl || fetch;
  const res = await doFetch(`${internalBaseUrl()}/api/providers/${connectionId}/models`, {
    headers,
    cache: "no-store",
    signal: combined,
  });
  if (!res?.ok) return null;
  const body = await res.json().catch(() => null);
  if (!body || body.error || body.warningCode) return null;
  if (!Array.isArray(body.models) || body.models.length === 0) return null;
  return body.models;
}

/**
 * Fetch the live catalog once per connection (sequentially).
 * @returns {Promise<Array<{ connectionId: string|null, ok: boolean, ids: Set<string>|null }>>}
 */
export async function fetchCatalogsForConnections(connections = [], { providerId, signal = null, fetchImpl = null } = {}) {
  const prefixes = providerId ? importPrefixes(providerId) : [];
  const out = [];
  for (const connection of connections || []) {
    const connectionId = connection?.id ?? null;
    let ids = null;
    try {
      ids = await fetchViaConnectionCatalog(connection, prefixes);
      if (!ids) {
        const models = await fetchViaModelsRoute(connection, { signal, fetchImpl });
        if (models) ids = normalizeCatalogIds(models, prefixes);
      }
    } catch { ids = null; }
    out.push({ connectionId, ok: ids !== null && ids.size > 0, ids });
  }
  return out;
}

/**
 * Fetch fresh catalogs for every probe-eligible account of a provider.
 * Eligibility is resolved with a model hint (usually the first listed
 * model); any account missing here fails closed downstream.
 */
export async function fetchProviderCatalogs(providerId, { signal = null, modelId = "", fetchImpl = null } = {}) {
  const { accounts } = await listProbeAccounts(providerId, modelId);
  const connections = (accounts || []).map((a) => a?.connection).filter(Boolean);
  return fetchCatalogsForConnections(connections, { providerId, signal, fetchImpl });
}

/**
 * True only when every eligible account has a successful catalog fetch
 * and none of `checkIds` appears in any of them. Empty account lists,
 * missing entries, and failed fetches all fail closed.
 */
export function catalogAbsence(catalogs, accountConnectionIds, checkIds) {
  const wanted = (accountConnectionIds || []).filter((id) => id != null);
  if (wanted.length === 0) return false;
  const byId = new Map();
  for (const c of catalogs || []) {
    if (c?.connectionId != null) byId.set(c.connectionId, c);
  }
  const checks = (checkIds || []).filter(Boolean);
  for (const connectionId of wanted) {
    const entry = byId.get(connectionId);
    if (!entry?.ok || !entry.ids) return false;
    for (const id of checks) {
      if (entry.ids.has(id)) return false;
    }
  }
  return true;
}
