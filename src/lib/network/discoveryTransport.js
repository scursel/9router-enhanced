import { resolveConnectionProxyPolicy } from "./egressPolicy.js";
import { fetchPublic } from "@/shared/utils/ssrfGuard.js";

/**
 * Resolve egress policy for provider model discovery (authenticated /v1/models
 * listings and compatible-node dashboards). Uses the same strict isolation as
 * usage probes via buildConnectionProxyPolicy.
 */
export async function buildDiscoveryProxyPolicy(providerSpecificData) {
  const policy = await resolveConnectionProxyPolicy(providerSpecificData);
  return {
    policy,
    egressBlocked: policy.proxySource === "error" || policy.unresolvedRequiredProxy === true,
  };
}

/** @returns {typeof fetch | null} null when strict isolation forbids the request */
export function createDiscoveryFetchImpl(policy) {
  if (!policy || policy.proxySource === "error" || policy.unresolvedRequiredProxy === true) return null;
  if (!policy.proxyIntended && !policy.strictProxy) return fetch;
  return async (target, init) => {
    // Loading proxyFetch also wraps global fetch. Leave unproxied discovery untouched.
    const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
    return proxyAwareFetch(target, init, policy);
  };
}

/**
 * SSRF-safe discovery fetch with connection egress policy applied to every hop.
 */
export async function fetchDiscoveryPublic(url, init, { providerSpecificData, trustedOrigins = [] } = {}) {
  const { policy, egressBlocked } = await buildDiscoveryProxyPolicy(providerSpecificData);
  if (egressBlocked) {
    throw new Error("Blocked URL: required proxy unavailable");
  }
  init?.signal?.throwIfAborted();
  const fetchImpl = createDiscoveryFetchImpl(policy);
  return fetchPublic(url, init, {
    trustedOrigins,
    fetchImpl,
    conclusiveDnsOnCrossOriginRedirect: policy.strictProxy === true,
  });
}

export function modelsUrlFromBase(baseUrl) {
  // Chat overrides (Alibaba MaaS, custom OpenAI/Anthropic nodes) store the
  // full chat endpoint. Strip the chat leaf so /models resolves on the same host.
  let base = String(baseUrl).trim().replace(/\/$/, "");
  base = base
    .replace(/\/chat\/completions$/i, "")
    .replace(/\/messages$/i, "")
    .replace(/\/responses$/i, "");
  return `${base}/models`;
}

export function originOf(url) {
  try { return new URL(url).origin; } catch { return null; }
}
