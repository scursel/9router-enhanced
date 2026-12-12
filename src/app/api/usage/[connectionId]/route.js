// Ensure proxyFetch is loaded to patch globalThis.fetch
import "open-sse/index.js";

import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { isUnrecoverableRefreshError } from "open-sse/services/tokenRefresh.js";
import { getExecutor } from "open-sse/executors/index.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { USAGE_APIKEY_PROVIDERS } from "@/shared/constants/providers";
import { hasLocalBalanceConfigured } from "open-sse/services/usage/localBalance.js";
import { fetchUsdToBrlRate } from "@/lib/fxRate.js";
import { isLeaseConnection } from "open-sse/services/minimaxCodeLease.js";
import { ALIBABA_QUOTA_PROVIDERS } from "open-sse/config/alibabaQuotaConstants.js";
import { releaseRateLimitFromUsage } from "@/lib/rateLimitRelease.js";

// Detect auth-expired messages returned by usage providers instead of throwing
const AUTH_EXPIRED_PATTERNS = ["expired", "authentication", "unauthorized", "401", "re-authorize"];
function isAuthExpiredMessage(usage) {
  if (!usage?.message) return false;
  const msg = usage.message.toLowerCase();
  return AUTH_EXPIRED_PATTERNS.some((p) => msg.includes(p));
}

/**
 * Refresh credentials using executor and update database
 * @param {boolean} force - Skip needsRefresh check and always attempt refresh
 * @returns Promise<{ connection, refreshed: boolean }>
 */
export async function refreshAndUpdateCredentials(connection, force = false, proxyOptions = null) {
  // Re-read latest tokens: OpenAI rotates the refresh token on every refresh, and
  // refreshing with a stale snapshot (reuse) revokes the whole session → account logout.
  const latest = connection.id ? await getProviderConnectionById(connection.id) : null;
  if (latest) connection = latest;

  const executor = getExecutor(connection.provider);

  // Build credentials object from connection
  const credentials = {
    accessToken: connection.accessToken,
    refreshToken: connection.refreshToken,
    idToken: connection.idToken,
    expiresAt: connection.expiresAt || connection.tokenExpiresAt,
    lastRefreshAt: connection.lastRefreshAt,
    connectionId: connection.id,
    providerSpecificData: connection.providerSpecificData,
    // For GitHub
    copilotToken: connection.providerSpecificData?.copilotToken,
    copilotTokenExpiresAt: connection.providerSpecificData?.copilotTokenExpiresAt,
  };

  // Check if refresh is needed (skip when force=true)
  const needsRefresh = force || executor.needsRefresh(credentials);

  if (!needsRefresh) {
    return { connection, refreshed: false };
  }

  // Use executor's refreshCredentials method (with optional proxy)
  const refreshResult = await executor.refreshCredentials(credentials, console, proxyOptions);

  // Refresh token reused/invalidated — token family is revoked; do not continue with the dead token.
  if (refreshResult && isUnrecoverableRefreshError(refreshResult)) {
    throw new Error("Refresh token invalid or reused. Please re-authorize the connection.");
  }

  if (!refreshResult) {
    // Refresh failed but we still have an accessToken — try with existing token
    if (connection.accessToken) {
      return { connection, refreshed: false };
    }
    throw new Error("Failed to refresh credentials. Please re-authorize the connection.");
  }

  // Build update object
  const now = new Date().toISOString();
  const updateData = {
    updatedAt: now,
  };

  // Update accessToken if present
  if (refreshResult.accessToken) {
    updateData.accessToken = refreshResult.accessToken;
  }

  // Update refreshToken if present
  if (refreshResult.refreshToken) {
    updateData.refreshToken = refreshResult.refreshToken;
  }

  if (refreshResult.idToken) {
    updateData.idToken = refreshResult.idToken;
  }

  if (refreshResult.lastRefreshAt) {
    updateData.lastRefreshAt = refreshResult.lastRefreshAt;
  }

  // Update token expiry
  if (refreshResult.expiresIn) {
    updateData.expiresAt = new Date(Date.now() + refreshResult.expiresIn * 1000).toISOString();
    updateData.expiresIn = refreshResult.expiresIn;
  } else if (refreshResult.expiresAt) {
    updateData.expiresAt = refreshResult.expiresAt;
  }

  // Handle provider-specific data (copilotToken for GitHub, etc.)
  const providerSpecificUpdates = {
    ...(refreshResult.providerSpecificData || {}),
    ...(refreshResult.copilotToken ? { copilotToken: refreshResult.copilotToken } : {}),
    ...(refreshResult.copilotTokenExpiresAt ? { copilotTokenExpiresAt: refreshResult.copilotTokenExpiresAt } : {}),
  };
  if (Object.keys(providerSpecificUpdates).length > 0) {
    updateData.providerSpecificData = {
      ...(connection.providerSpecificData || {}),
      ...providerSpecificUpdates,
    };
  }

  // Update database
  await updateProviderConnection(connection.id, updateData);

  // Return updated connection
  const updatedConnection = {
    ...connection,
    ...updateData,
    providerSpecificData: updateData.providerSpecificData || connection.providerSpecificData,
  };

  return {
    connection: updatedConnection,
    refreshed: true,
  };
}

/**
 * GET /api/usage/[connectionId] - Get usage data for a specific connection
 */
export async function GET(request, { params }) {
  let connection;
  try {
    const { connectionId } = await params;
    const force = new URL(request.url).searchParams.get("force") === "1";


    // Get connection from database
    connection = await getProviderConnectionById(connectionId);
    if (!connection) {
      return Response.json({ error: "Connection not found" }, { status: 404 });
    }

    // Allow OAuth connections, plus whitelisted apikey providers (glm/minimax/kiro/...)
    // Kiro's headless api-key flow persists authType "api_key" (underscore) while
    // generic apikey providers persist "apikey" — accept both spellings here.
    const isOAuth = connection.authType === "oauth";
    const isApikeyAuth =
      connection.authType === "apikey" || connection.authType === "api_key";
    const isApikeyEligible =
      isApikeyAuth && USAGE_APIKEY_PROVIDERS.includes(connection.provider);
    const hasLocalBalance = hasLocalBalanceConfigured(connection);
    // Lease connections borrow the desktop app's token inside the usage handler.
    const isLease = isLeaseConnection(connection);

    if (!isOAuth && !isApikeyEligible && !hasLocalBalance && !isLease) {
      return Response.json({ message: "Usage not available for this connection" });
    }

    // Resolve connection proxy config; force strictProxy=false so OAuth refresh falls back to direct on failure,
    // except for cookie-based console quota collectors which must never leak session cookies over direct IP.
    const isAlibabaQuota = ALIBABA_QUOTA_PROVIDERS.has(connection.provider);
    const buildQuotaProxyOptions = (conn, cfg) => {
      const rawPoolId = typeof conn?.providerSpecificData?.proxyPoolId === "string"
        ? conn.providerSpecificData.proxyPoolId.trim()
        : "";
      const hasRawPoolId = Boolean(rawPoolId && rawPoolId !== "__none__");
      const proxyIntended =
        Boolean(cfg?.proxyPoolId) ||
        hasRawPoolId ||
        cfg?.connectionProxyEnabled === true ||
        Boolean(cfg?.vercelRelayUrl) ||
        cfg?.source === "error";
      const strictProxy = isAlibabaQuota
        ? (cfg?.strictProxy === true || proxyIntended)
        : false;
      const base = {
        proxyPoolId: cfg?.proxyPoolId || (hasRawPoolId ? rawPoolId : null),
        proxySource: cfg?.source || "none",
        connectionProxyEnabled: cfg?.connectionProxyEnabled === true,
        connectionProxyUrl: cfg?.connectionProxyUrl || "",
        connectionNoProxy: cfg?.connectionNoProxy || "",
        vercelRelayUrl: cfg?.vercelRelayUrl || "",
        strictProxy,
      };
      if (!isAlibabaQuota) return base;
      return {
        ...base,
        proxyIntended,
        requireHttpsRelay: true,
        disableEnvFallback: proxyIntended,
        suppressErrorLogs: true,
        unresolvedRequiredProxy:
          proxyIntended && !base.connectionProxyUrl && !base.vercelRelayUrl,
      };
    };

    let proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData);
    let proxyOptions = buildQuotaProxyOptions(connection, proxyConfig);

    // Refresh credentials only for OAuth connections (apikey has no token refresh)
    if (isOAuth) {
      try {
        const result = await refreshAndUpdateCredentials(connection, false, proxyOptions);
        connection = result.connection;
      } catch (refreshError) {
        console.error("[Usage API] Credential refresh failed:", refreshError);
        return Response.json({
          error: `Credential refresh failed: ${refreshError.message}`
        }, { status: 401 });
      }
    }

    let liveFxRate = null;
    const localCfg = connection.providerSpecificData?.localBalance;
    if (
      hasLocalBalance &&
      localCfg?.currency === "BRL" &&
      localCfg?.fxMode === "auto"
    ) {
      try {
        const fxResult = await fetchUsdToBrlRate({ force });
        liveFxRate = fxResult?.rate ?? null;
      } catch {
        // Fail-open to stored fxRate
      }
    }

    // Re-read connection snapshot before dispatching cookie quota calls so a concurrent
    // PUT/DELETE during proxy/FX awaits cannot send a revoked cookie or stale proxy.
    if (isAlibabaQuota) {
      const latest = await getProviderConnectionById(connectionId);
      if (!latest) {
        return Response.json({ error: "Connection not found" }, { status: 404 });
      }
      if (latest.updatedAt !== connection.updatedAt) {
        connection = latest;
        proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData);
        proxyOptions = buildQuotaProxyOptions(connection, proxyConfig);
      }
    }

    // A 429-limited account needs a fresh read (not the cached one) to prove its quota is back.
    const isRateLimited = Number(connection.errorCode) === 429;
    const readOptions = { force: force || isRateLimited, liveFxRate };
    const readStartedAt = Date.now();

    // Fetch usage from provider API (connection.id originates from DB connection record / route params)
    let usage = await getUsageForProvider(
      { ...connection, id: connection.id || connectionId },
      proxyOptions,
      readOptions,
    );

    // If provider returned an auth-expired message instead of throwing,
    // force-refresh token and retry once (OAuth only)
    if (isOAuth && isAuthExpiredMessage(usage) && connection.refreshToken) {
      try {
        const retryResult = await refreshAndUpdateCredentials(connection, true, proxyOptions);
        connection = retryResult.connection;
        usage = await getUsageForProvider(
          { ...connection, id: connection.id || connectionId },
          proxyOptions,
          readOptions,
        );
      } catch (retryError) {
        console.warn(`[Usage] ${connection.provider}: force refresh failed: ${retryError.message}`);
      }
    }

    if (isRateLimited) {
      try {
        await releaseRateLimitFromUsage(connection.id || connectionId, usage, readStartedAt);
      } catch (error) {
        console.warn(`[Usage] ${connection.provider}: failed to release 429 lock: ${error.message}`);
      }
    }

    return Response.json(usage);
  } catch (error) {
    const provider = connection?.provider ?? "unknown";
    const redactError = !connection || ALIBABA_QUOTA_PROVIDERS.has(provider);
    if (redactError) {
      console.warn(`[Usage] ${provider}: ${error?.name || "Error"}`);
      return Response.json({ error: "Failed to fetch usage" }, { status: 500 });
    }
    const message = error?.message || "Failed to fetch usage";
    console.warn(`[Usage] ${provider}: ${message}`);
    return Response.json({ error: message }, { status: 500 });
  }
}
