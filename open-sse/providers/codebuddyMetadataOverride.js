// Server-side bridge between the live CodeBuddy product-config reader and the
// synchronous capability picker modules (which are also bundled in the
// browser and therefore cannot touch the DB/network directly).
//
// capabilities.js / thinkingLevels.js receive the source through set*Source;
// the cache lives in codebuddyModels.js on globalThis so every Next route chunk
// sees the same catalog.

import { setProviderCapsSource } from "./capabilities.js";
import { setProviderThinkingLevelsSource } from "./thinkingLevels.js";
import {
  CODEBUDDY_PROVIDER_IDS,
  normalizeCodeBuddyProvider,
} from "./codebuddyCatalog.js";
import {
  getCodeBuddyModelMetadata,
  resolveCodeBuddyModels,
} from "../services/codebuddyModels.js";

const REFRESH_MS = 10 * 60 * 1000;
const OVERRIDE_STATE_KEY = "__9rCodeBuddyMetadataOverrideState";

function getState() {
  if (!globalThis[OVERRIDE_STATE_KEY]) {
    globalThis[OVERRIDE_STATE_KEY] = { lastRefreshAttempt: 0, refreshPromise: null };
  }
  return globalThis[OVERRIDE_STATE_KEY];
}

/**
 * Install the live metadata readers into the synchronous capability tables.
 * Does not hit the DB/network; call refreshCodeBuddyMetadataFromDb() to warm
 * the cache. Lookups trigger a background refresh once the cache ages out.
 */
export function installCodeBuddyMetadataSource() {
  setProviderCapsSource({
    getCaps(provider, model) {
      if (!normalizeCodeBuddyProvider(provider)) return null;
      maybeRefresh();
      return getCodeBuddyModelMetadata(provider, model)?.caps || null;
    },
  });
  setProviderThinkingLevelsSource({
    getLevels(provider, model) {
      if (!normalizeCodeBuddyProvider(provider)) return null;
      maybeRefresh();
      return getCodeBuddyModelMetadata(provider, model)?.thinkingLevels || null;
    },
  });
  // Avoid an immediate DB/network fetch during install; the caller decides
  // when to warm the cache (instrumentation / /v1/models).
  const state = getState();
  if (!state.lastRefreshAttempt) state.lastRefreshAttempt = Date.now();
}

function maybeRefresh() {
  if (globalThis.__routerModelSync) return;
  const state = getState();
  if (Date.now() - state.lastRefreshAttempt < REFRESH_MS) return;
  state.lastRefreshAttempt = Date.now();
  refreshCodeBuddyMetadataFromDb().catch(() => {});
}

/**
 * Warm/refresh the catalog for the active CodeBuddy connections. Never rejects.
 */
export async function refreshCodeBuddyMetadataFromDb(options = {}) {
  if (globalThis.__routerModelSync) return;
  // Background refresh is automatic sync: CONNECTION_MODEL_SYNC=off suppresses
  // it (manual/user-driven catalog reads still work). An explicitly injected
  // fetchImpl (tests) bypasses the policy resolution below.
  if (!options.fetchImpl
    && String(process.env.CONNECTION_MODEL_SYNC || "").trim().toLowerCase() === "off") {
    return null;
  }
  const state = getState();
  if (state.refreshPromise) return state.refreshPromise;
  state.lastRefreshAttempt = Date.now();
  state.refreshPromise = (async () => {
    try {
      const { getProviderConnections, updateProviderConnection } = await import("@/lib/db/index.js");
      const discovery = options.fetchImpl
        ? null
        : await import("@/lib/network/discoveryTransport.js");
      const connections = await getProviderConnections({ isActive: true });
      for (const providerId of CODEBUDDY_PROVIDER_IDS) {
        const candidates = connections.filter(
          (candidate) => candidate.provider === providerId && (candidate.accessToken || candidate.apiKey)
        );
        for (const conn of candidates) {
          // Same egress policy as every other discovery call: a strict-proxy
          // connection whose required proxy is unavailable makes zero direct
          // requests (token refresh rides the same routed fetchImpl).
          let routedFetchImpl = options.fetchImpl;
          if (!routedFetchImpl && discovery) {
            const { policy, egressBlocked } = await discovery.buildDiscoveryProxyPolicy(conn.providerSpecificData || {});
            if (egressBlocked) continue;
            routedFetchImpl = discovery.createDiscoveryFetchImpl(policy) || undefined;
          }
          const result = await resolveCodeBuddyModels(conn, providerId, {
            ...options,
            ...(routedFetchImpl ? { fetchImpl: routedFetchImpl } : {}),
            // The resolver cache may still be within its TTL when the
            // background refresh decides to refresh; force a real fetch.
            forceRefresh: true,
            onCredentialsRefreshed: async (refreshed) => {
              const updates = {
                accessToken: refreshed.accessToken,
                refreshToken: refreshed.refreshToken || conn.refreshToken,
              };
              if (Number.isFinite(refreshed.expiresIn)) {
                updates.expiresAt = new Date(Date.now() + refreshed.expiresIn * 1000).toISOString();
                updates.expiresIn = refreshed.expiresIn;
              }
              await updateProviderConnection(conn.id, updates);
            },
          });
          if (result?.models?.length) break;
        }
      }
    } catch (err) {
      options.log?.warn?.("CODEBUDDY_MODELS", `Metadata refresh failed: ${err?.message || err}`);
    } finally {
      state.refreshPromise = null;
    }
  })();
  return state.refreshPromise;
}
