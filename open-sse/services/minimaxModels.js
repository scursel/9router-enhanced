import { createHash } from "node:crypto";
import minimaxProvider from "../providers/registry/minimax.js";

const TTL_MS = 10 * 60 * 1000;
const MAX_ACCOUNTS = 128;
const cache = new Map();

async function fetchModels(url, headers, fetchImpl, proxyOptions) {
  try {
    const response = await fetchImpl(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    }, proxyOptions);
    if (!response.ok) return null;
    const { data } = await response.json();
    if (!Array.isArray(data)) return null;
    const models = data.filter((m) => typeof m?.id === "string" && m.id.trim());
    return models.length ? models : null;
  } catch {
    return null;
  }
}

/**
 * Live MiniMax model list.
 *
 * `fetchImpl` + `proxyOptions` are the connection's own egress policy: the
 * discovery request carries the MiniMax key, so a connection that isolates its
 * traffic must not reach api.minimax.io from the direct IP. Callers with a
 * configured proxy hand in proxyAwareFetch and the policy (a failed proxy then
 * fails closed under strictProxy); callers without one keep the ambient fetch,
 * which is already the env-proxied global.
 */
export async function resolveMiniMaxModels(connection, fetchImpl = fetch, proxyOptions = null) {
  const key = connection?.apiKey;
  if (!key) return null;
  // The proxy policy is part of the cache identity: two connections may share a
  // key while requiring different egress.
  const proxyTag = proxyOptions
    ? `${proxyOptions.connectionProxyUrl || ""}|${proxyOptions.vercelRelayUrl || ""}|${proxyOptions.strictProxy ? 1 : 0}|${proxyOptions.disableEnvFallback ? 1 : 0}`
    : "";
  const fingerprint = createHash("sha256").update(`${key}\u0000${proxyTag}`).digest("hex");
  const previous = cache.get(fingerprint);
  if (previous?.pending) return previous.pending;
  if (previous?.expiresAt > Date.now()) return previous.result;

  const pending = (async () => {
    const [openai, anthropic] = await Promise.all([
      fetchModels("https://api.minimax.io/v1/models", { Authorization: `Bearer ${key}` }, fetchImpl, proxyOptions),
      fetchModels("https://api.minimax.io/anthropic/v1/models", {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      }, fetchImpl, proxyOptions),
    ]);
    const lists = {
      openai: openai ?? previous?.lists?.openai,
      anthropic: anthropic ?? previous?.lists?.anthropic,
    };
    const names = new Map();
    for (const model of [...(lists.openai ?? []), ...(lists.anthropic ?? [])]) {
      names.set(model.id, model.display_name || names.get(model.id) || model.id);
    }

    // Keep statically declared service models and provide an offline fallback.
    // The existing catalog layer fills context and output metadata.
    const byId = new Map(minimaxProvider.models.map((model) => [model.id, model]));
    for (const [id, name] of names) {
      const existing = byId.get(id);
      byId.set(id, { ...existing, id, name: name === id ? existing?.name || id : name });
    }
    const result = names.size ? { models: [...byId.values()] } : null;
    cache.set(fingerprint, {
      result,
      lists,
      expiresAt: Date.now() + (openai && anthropic ? TTL_MS : 30_000),
    });
    return result;
  })();
  if (cache.size >= MAX_ACCOUNTS && !previous) cache.delete(cache.keys().next().value);
  cache.set(fingerprint, { pending });
  return pending;
}
