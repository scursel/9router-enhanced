/**
 * Recover Claude OAuth model locks invalidated by a usage reset outside 9router.
 *
 * A Claude 429 carries the upstream window reset time (often hours or days away),
 * and the local model lock keeps that deadline. A limit reset grant consumed in
 * claude.ai or Claude Code frees the upstream window immediately, but the lock
 * would keep rejecting requests until the old deadline. Before reporting every
 * account as limited, ask the OAuth usage endpoint whether the window is still
 * exhausted and clear the stale lock when it is not.
 *
 * The release is delegated to `releaseRateLimitFromUsage` in
 * `@/lib/rateLimitRelease.js` — the same helper the dashboard usage read uses.
 * That keeps one implementation of the capacity rules (per-model Claude
 * windows, fresh-429 re-read guard) instead of clearing every lock from a
 * stale snapshot: a probe for one model releases only that model's lock
 * while another window stays exhausted.
 */

import { getProviderConnections } from "@/lib/localDb";
import { describeEgressError, resolveConnectionProxyPolicy } from "@/lib/network/egressPolicy";
import { isModelLockActive } from "open-sse/services/accountFallback.js";
import { isClaudeUsageAvailable, releaseRateLimitFromUsage } from "@/lib/rateLimitRelease.js";
import { getClaudeUsage } from "open-sse/services/usage/claude.js";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";
import * as log from "../utils/logger.js";

export { isClaudeUsageAvailable };

// A genuinely limited account keeps failing requests, so cap the probes at one
// usage read per connection every 5 min instead of adding one GET per request.
// Matches the usage cache TTL so a probe never reads fresher data than the UI.
const PROBE_TTL_MS = 300_000;
const probeTimes = new Map();

async function probeConnection(conn, model) {
  let connection = conn;
  // Declared here so the failure log can redact according to the policy that
  // was actually used, even when resolution itself threw.
  let proxyOptions = null;
  try {
    // The probe reads the OAuth usage endpoint with the account's bearer, so it
    // rides the connection's own egress policy: a strict pool never falls back
    // to the direct IP (the refresh inside this probe neither), and a plain
    // connection keeps the official fail-open recovery behaviour.
    proxyOptions = await resolveConnectionProxyPolicy(connection.providerSpecificData || {});

    try {
      const refreshed = await refreshAndUpdateCredentials(connection, false, proxyOptions);
      connection = refreshed.connection || connection;
    } catch (refreshError) {
      log.debug("AUTH", `claude | refresh before usage probe failed: ${describeEgressError(proxyOptions, refreshError)}`);
    }
    if (!connection.accessToken) return false;

    const readStartedAt = Date.now();
    const usage = await getClaudeUsage(connection.accessToken, proxyOptions, { force: true });
    // Fail closed: only an explicit capacity signal for the requested model
    // releases anything; error payloads and missing windows keep the lock.
    if (!isClaudeUsageAvailable(usage, model)) return false;
    return await releaseRateLimitFromUsage(connection.id, usage, readStartedAt);
  } catch (error) {
    log.debug("AUTH", `claude | usage recovery probe failed: ${describeEgressError(proxyOptions, error)}`);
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
