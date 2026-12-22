// Re-export from open-sse with localDb integration
import { getModelAliases, getComboByName, getProviderNodes, getProviderConnections } from "@/lib/localDb";
import { getCustomModel } from "@/lib/db/repos/aliasRepo.js";
import { readProviderCatalogs } from "@/lib/db/repos/connectionsRepo.js";
import { parseModel as parseModelCore, resolveModelAliasFromMap, getModelInfoCore } from "open-sse/services/model.js";
import REGISTRY from "open-sse/providers/registry/index.js";
import { getCatalogLifecycle } from "open-sse/providers/catalogOverride.js";
import { stripThinkingSuffix } from "open-sse/translator/concerns/thinkingUnified.js";
import * as log from "../utils/logger.js";

// Local provider alias overrides (HMR-friendly, applied on top of open-sse map)
const LOCAL_PROVIDER_ALIASES = {
  xmtp: "xiaomi-tokenplan",
  "xiaomi-tokenplan": "xiaomi-tokenplan",
};

const RESERVED_PROVIDER_PREFIXES = new Set(Object.keys(LOCAL_PROVIDER_ALIASES));
for (const entry of REGISTRY) {
  RESERVED_PROVIDER_PREFIXES.add(entry.id);
  if (entry.alias) RESERVED_PROVIDER_PREFIXES.add(entry.alias);
  for (const alias of entry.aliases || []) RESERVED_PROVIDER_PREFIXES.add(alias);
}

export function parseModel(modelStr) {
  const parsed = parseModelCore(modelStr);
  if (parsed?.providerAlias && LOCAL_PROVIDER_ALIASES[parsed.providerAlias]) {
    return { ...parsed, provider: LOCAL_PROVIDER_ALIASES[parsed.providerAlias] };
  }
  return parsed;
}

/**
 * Resolve model alias from localDb
 */
export async function resolveModelAlias(alias) {
  const aliases = await getModelAliases();
  return resolveModelAliasFromMap(alias, aliases);
}

async function resolveCompatibleChatModel(node, model) {
  const info = { provider: node.id, model };
  const baseModel = stripThinkingSuffix(model);
  if (!baseModel) return info;

  const registered = await getCustomModel(node.id, baseModel)
    || (node.prefix && node.prefix !== node.id && await getCustomModel(node.prefix, baseModel));
  if (!registered?.upstreamModelId) return info;

  const thinkingSuffix = model.match(/\([^()]+\)\s*$/)?.[0] || "";
  const upstreamModelId = thinkingSuffix
    ? stripThinkingSuffix(registered.upstreamModelId) + thinkingSuffix
    : registered.upstreamModelId;
  return { ...info, upstreamModelId };
}

/**
 * Get full model info (parse or resolve)
 */
export async function getModelInfo(modelStr, { resolveUpstreamId = false } = {}) {
  const parsed = parseModel(modelStr);

  if (!parsed.isAlias) {
    // Provider-node prefixes are user-defined. They must not override built-in
    // provider ids/aliases such as `cf`, `cloudflare-ai`, `openai`, or `hf`.
    if (!RESERVED_PROVIDER_PREFIXES.has(parsed.providerAlias)) {
      const openaiNodes = await getProviderNodes({ type: "openai-compatible" });
      const matchedOpenAI = openaiNodes.find((node) => node.prefix === parsed.providerAlias)
        || (resolveUpstreamId && openaiNodes.find((node) => node.id === parsed.providerAlias));
      if (matchedOpenAI) {
        return resolveUpstreamId
          ? resolveCompatibleChatModel(matchedOpenAI, parsed.model)
          : { provider: matchedOpenAI.id, model: parsed.model };
      }

      const anthropicNodes = await getProviderNodes({ type: "anthropic-compatible" });
      const matchedAnthropic = anthropicNodes.find((node) => node.prefix === parsed.providerAlias);
      if (matchedAnthropic) {
        return { provider: matchedAnthropic.id, model: parsed.model };
      }

      const embeddingNodes = await getProviderNodes({ type: "custom-embedding" });
      const matchedEmbedding = embeddingNodes.find((node) => node.prefix === parsed.providerAlias);
      if (matchedEmbedding) {
        return { provider: matchedEmbedding.id, model: parsed.model };
      }
    }
    return {
      provider: parsed.provider,
      model: parsed.model
    };
  }

  // Check if this is a combo name before resolving as alias
  // This prevents combo names from being incorrectly routed to providers
  const combo = await getComboByName(parsed.model);
  if (combo) {
    // Return null provider to signal this should be handled as combo
    // The caller (handleChat) will detect this and handle it as combo
    return { provider: null, model: parsed.model };
  }

  return fallbackToClaudeOAuth(await getModelInfoCore(modelStr, getModelAliases));
}

/**
 * Check if model is a combo and get models list
 * @returns {Promise<string[]|null>} Array of models or null if not a combo
 */
export async function getComboModels(modelStr) {
  // Only check if it's not in provider/model format
  if (modelStr.includes("/")) return null;

  const combo = await getComboByName(modelStr);
  if (combo && combo.models && combo.models.length > 0) {
    return filterRetiredComboMembers(combo.models);
  }
  return null;
}

// Matching is prefix-aware: gateways report ids like `anthropic/claude-sonnet-5` while
// the member may carry only the trailing segment.
function sameModelId(candidate, model) {
  if (typeof candidate !== "string" || !candidate.trim()) return false;
  const bare = (id) => id.split("/").pop();
  return candidate.trim() === model || bare(candidate.trim()) === bare(model);
}

// models.dev lifecycle signal (T-D), fail-open like everything the catalog
// hints at here: a missing/partial catalog file or a test harness that mocks
// the reader only more narrowly means "the feed has no opinion".
function feedLifecycleIsRetired(providerId, modelId) {
  try {
    return getCatalogLifecycle(providerId, modelId) === "retired";
  } catch {
    return false;
  }
}

// Skip only combo members that models.dev marks retired AND that no account still lists
// (synced catalog) or curates (enabledModels). The stored combo is never changed. A model
// merely absent from a listing keeps its place: lists can be partial, and a real 404 moves
// the combo to its next member anyway.
async function filterRetiredComboMembers(models) {
  const kept = [];
  for (const member of models) {
    if (await isRetiredEverywhere(member)) {
      log.warn("COMBO", `skipping "${member}": models.dev marks it retired and no account lists it`);
    } else kept.push(member);
  }
  // Fail-open: with nothing left, let the provider return the real error.
  return kept.length ? kept : [...models];
}

async function isRetiredEverywhere(member) {
  try {
    const info = await getModelInfo(member, { resolveUpstreamId: true });
    if (!info?.provider || !info?.model || !feedLifecycleIsRetired(info.provider, info.model)) return false;
    const accounts = await getProviderConnections({ provider: info.provider, isActive: true });
    // Passthrough providers accept ids their listing never mentions.
    if (!accounts.length || providerIsPassthrough(info.provider)) return false;
    const model = info.upstreamModelId ? stripThinkingSuffix(info.upstreamModelId) : info.model;
    const curated = accounts.flatMap((account) => account.providerSpecificData?.enabledModels || []);
    if (curated.some((id) => sameModelId(id, info.model))) return false;
    const catalog = (await readProviderCatalogs(new Set([info.provider]))).get(info.provider);
    return !catalog?.models.some((entry) => sameModelId(entry?.id, model));
  } catch (error) {
    log.warn("COMBO", `could not check "${member}" (${error?.name})`);
    return false;
  }
}

function providerIsPassthrough(providerId) {
  return REGISTRY.some((entry) => entry.id === providerId && entry.passthroughModels === true);
}

// A bare `claude-*` id infers provider "anthropic" (API key). When no anthropic
// connection is active but a Claude OAuth connection is, use "claude" instead of
// failing with "No active credentials for provider: anthropic" (same idea as the
// Codex-only gpt-* rules in open-sse/services/model.js).
async function fallbackToClaudeOAuth(info) {
  if (info?.provider !== "anthropic") return info;
  const hasActive = async (provider) =>
    (await getProviderConnections({ provider, isActive: true })).length > 0;
  if (await hasActive("anthropic")) return info;
  if (!(await hasActive("claude"))) return info;
  return { ...info, provider: "claude" };
}
