/**
 * Egress policy for everything that leaves the process on behalf of a
 * connection but is not a chat completion: usage probes, credential refresh,
 * quota and reset calls, quota auto-ping.
 *
 * Those paths used to rebuild `{connectionProxyUrl, strictProxy: false}` on
 * their own, which silently dropped the caller's policy: a connection the
 * operator isolated could still answer over the direct IP, could borrow
 * HTTPS_PROXY, could ride a plaintext relay, and could downgrade TLS on a
 * retry. Building the policy here, from the one resolver in
 * ./connectionProxy.js, keeps isolation intact without inventing it.
 */

import { resolveConnectionProxyConfig } from "./connectionProxy.js";

// Safely normalize any value into a trimmed string.
function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

/**
 * Normalize a resolved connection proxy config into the egress policy that
 * proxyAwareFetch takes as its third argument.
 *
 * Every path that leaves the process on behalf of a connection (usage probes,
 * credential refresh, quota and reset calls) has to hand over the caller's
 * policy instead of rebuilding `{connectionProxyUrl, strictProxy:false}`: a
 * rebuilt object silently drops strictProxy, so a connection the operator
 * isolated could still answer over the direct IP, could borrow HTTPS_PROXY,
 * could ride a plaintext relay, and could downgrade TLS on the retry.
 *
 * Two rules keep the official behaviour intact:
 *   - isolation is never invented. `strictProxy` comes from the pool's own flag
 *     (resolveConnectionProxyConfig keeps it even for an unusable pool, so a
 *     strict pool that is inactive or saved without a url still fails closed)
 *     or from an explicit caller request;
 *   - a connection without isolation keeps exactly the old policy: a failed
 *     proxy falls back to direct, as upstream intends.
 *
 * @param {object} config - output of resolveConnectionProxyConfig
 * @param {{ forceStrictProxy?: boolean, strictWhenProxyIntended?: boolean }} [options]
 *   strictWhenProxyIntended: cookie-based console collectors (Alibaba token
 *   plan) must never leak a session cookie over the direct IP, so for them a
 *   merely intended proxy already demands isolation.
 * @returns {object} proxyOptions for proxyAwareFetch
 */
export function buildConnectionProxyPolicy(config = {}, options = {}) {
  const cfg = config || {};
  const connectionProxyUrl = normalizeString(cfg.connectionProxyUrl);
  const vercelRelayUrl = normalizeString(cfg.vercelRelayUrl);
  const proxyPoolId = normalizeString(cfg.proxyPoolId) || null;
  const connectionProxyEnabled = cfg.connectionProxyEnabled === true;

  // Same predicate proxyAwareFetch uses to decide that a direct request would
  // contradict the caller: a pool was assigned, a legacy proxy is enabled, a
  // relay is configured, or resolution itself failed.
  const proxyIntended = Boolean(
    proxyPoolId ||
      connectionProxyEnabled ||
      connectionProxyUrl ||
      vercelRelayUrl ||
      cfg.source === "error" ||
      cfg.proxyIntended === true
  );

  const strictProxy =
    cfg.strictProxy === true ||
    options.forceStrictProxy === true ||
    (options.strictWhenProxyIntended === true && proxyIntended);

  const policy = {
    connectionProxyEnabled,
    connectionProxyUrl,
    connectionNoProxy: normalizeString(cfg.connectionNoProxy),
    vercelRelayUrl,
    proxyPoolId,
    proxySource: cfg.source || cfg.proxySource || "none",
    strictProxy,
    proxyIntended,
  };

  // A caller may pin TLS verification on the policy itself; keep it either way.
  if (cfg.strictTls === true) policy.strictTls = true;

  if (!strictProxy) return policy;

  return {
    ...policy,
    // A bearer token or session cookie must not ride a plaintext relay.
    requireHttpsRelay: true,
    // Isolation means "the proxy this connection was given, or nothing": an env
    // proxy is another egress the operator did not choose.
    disableEnvFallback: true,
    // Strict failures are expected to fail closed, so keep the transport detail
    // (proxy url, tunnel host) out of the error text and out of the log.
    suppressErrorLogs: true,
    // Probes and resets carry credentials: no insecure-TLS downgrade.
    strictTls: true,
    // Nothing resolved although a proxy is required — proxyAwareFetch must
    // refuse instead of reaching for the direct interface.
    unresolvedRequiredProxy: proxyIntended && !connectionProxyUrl && !vercelRelayUrl,
  };
}

/**
 * Resolve a connection's proxy config and normalize it in one step.
 * @param {object} providerSpecificData
 * @param {{ forceStrictProxy?: boolean, strictWhenProxyIntended?: boolean }} [options]
 */
export async function resolveConnectionProxyPolicy(
  providerSpecificData = {},
  options = {}
) {
  const config = await resolveConnectionProxyConfig(providerSpecificData || {});
  return buildConnectionProxyPolicy(config, options);
}

/**
 * Error text for a probe/reset log. A suppressing policy already made the
 * transport message generic; this keeps a proxy url or tunnel host from being
 * put back into the log by the caller.
 * @param {object|null} policy - proxyOptions handed to proxyAwareFetch
 * @param {unknown} error
 */
export function describeEgressError(policy, error) {
  const text = String(
    (error && (error.message || error.name)) || "unknown error"
  );
  if (policy?.suppressErrorLogs !== true) return text;
  return text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s,;)"']+/gi, "<proxy>");
}
