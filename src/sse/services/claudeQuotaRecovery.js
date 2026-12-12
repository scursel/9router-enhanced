/**
 * Recover Claude OAuth model locks invalidated by a usage reset outside 9router.
 *
 * A Claude 429 carries the upstream window reset time (often hours or days away),
 * and the local model lock keeps that deadline. A limit reset grant consumed in
 * claude.ai or Claude Code frees the upstream window immediately, but the lock
 * would keep rejecting requests until the old deadline. Before reporting every
 * account as limited — and, since d70dace4, in the background while another
 * account serves the request — ask the OAuth usage endpoint whether the window
 * is still exhausted and release the stale lock when it is not.
 *
 * Adapted from upstream `33d105a4`/`d70dace4`
 * (`src/sse/services/claudeQuotaRecovery.js`), with the release itself delegated
 * to `releaseRateLimitFromUsage` in `@/lib/rateLimitRelease.js` — the same
 * helper the dashboard usage read uses. That keeps one implementation of the
 * capacity rules (per-model Claude windows, fresh-429 re-read guard) instead of
 * upstream's clear-every-lock-from-a-stale-snapshot write: a probe for one
 * model releases only that model's lock while another window stays exhausted.
 */

import { getProviderConnections } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { isModelLockActive } from "open-sse/services/accountFallback.js";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";
import * as log from "../utils/logger.js";

// A genuinely limited account keeps failing requests, so cap the probes at one
// usage read per connection every 5 min instead of adding one GET per request.
// Matches the usage cache TTL so a probe never reads fresher data than the UI.
const PROBE_TTL_MS = 300_000;
const probeTimes = new Map();

function buildProxyOptions(config) {
  return {
    connectionProxyEnabled: config.connectionProxyEnabled === true,
    connectionProxyUrl: config.connectionProxyUrl || "",
    connectionNoProxy: config.connectionNoProxy || "",
    vercelRelayUrl: config.vercelRelayUrl || "",
    strictProxy: false,
  };
}

async function probeConnection(conn, model) {
  let connection = conn;
  try {
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    const proxyOptions = buildProxyOptions(proxyConfig);

    try {
      const refreshed = await refreshAndUpdateCredentials(connection, false, proxyOptions);
      connection = refreshed.connection || connection;
    } catch (refreshError) {
      log.debug("AUTH", `claude | refresh before usage probe failed: ${refreshError.message}`);
    }
    if (!connection.accessToken) return false;

    // Lazy imports: account selection imports this module for every provider,
    // but the usage endpoint and the release helper are only needed when a
    // claude probe actually runs. Loading them up front would also drag the
    // usage route graph into every auth consumer (the probe already reaches
    // that route statically for the credential refresh, like the Codex probe).
    const { getClaudeUsage } = await import("open-sse/services/usage/claude.js");
    const { isClaudeUsageAvailable, releaseRateLimitFromUsage } = await import("@/lib/rateLimitRelease.js");

    const readStartedAt = Date.now();
    const usage = await getClaudeUsage(connection.accessToken, proxyOptions, { force: true });
    // Fail closed: only an explicit capacity signal for the requested model
    // releases anything; error payloads and missing windows keep the lock.
    if (!isClaudeUsageAvailable(usage, model)) return false;
    return await releaseRateLimitFromUsage(connection.id, usage, readStartedAt);
  } catch (error) {
    log.debug("AUTH", `claude | usage recovery probe failed: ${error.message}`);
    return false;
  }
}

/**
 * Probe locked Claude OAuth connections and clear locks the upstream has released.
 * @param {string} providerId - resolved provider id
 * @param {string|null} model - requested model
 * @returns {Promise<boolean>} true when at least one connection was unlocked
 */
export async function recoverClaudeRateLimitLocks(providerId, model) {
  if (providerId !== "claude") return false;

  try {
    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    const now = Date.now();
    for (const [id, probedAt] of probeTimes) {
      if (now - probedAt >= PROBE_TTL_MS) probeTimes.delete(id);
    }

    const locked = connections.filter((conn) =>
      conn.authType === "oauth" && isModelLockActive(conn, model) && Number(conn.errorCode) === 429
    );
    if (locked.length === 0) return false;

    let recovered = false;
    for (const conn of locked) {
      if (now - (probeTimes.get(conn.id) || 0) < PROBE_TTL_MS) continue;
      // Claim the slot before awaiting so concurrent requests share one probe.
      probeTimes.set(conn.id, now);
      if (await probeConnection(conn, model)) recovered = true;
    }
    return recovered;
  } catch (error) {
    log.debug("AUTH", `claude | usage recovery failed: ${error.message}`);
    return false;
  }
}
