// Which models a sweep tests for a provider: built-ins + custom records +
// (for live-catalog and compatible providers) the live /models list, minus
// disabled models. Deduped by id — custom wins over live, builtin wins
// over live (a live-only id keeps source "live"); dropped duplicate
// sources are recorded as shadowedSources so applying a removal can
// suppress the remaining catalog copies too.
//
// The generation snapshot is taken BEFORE the slow live fetch: a model
// re-added during discovery must not be mistaken for the original.
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import {
  getCustomModels, getDisabledByProvider, getAdapter, getAllModelGenerationsTx,
} from "@/lib/db/index.js";
import { fetchLiveModels, resolveStorageAlias } from "@/lib/modelImport/candidates.js";
import { LIVE_CATALOG_PROVIDERS } from "@/shared/utils/importProviderModels.js";
import {
  isOpenAICompatibleProvider,
  isAnthropicCompatibleProvider,
} from "@/shared/constants/providers.js";

export { resolveStorageAlias };

function kindOf(model) {
  return model?.kind || model?.type || "llm";
}

export async function listModelsToTest(providerId) {
  const storageAlias = resolveStorageAlias(providerId);
  const disabled = new Set(await getDisabledByProvider(storageAlias));

  // Generation snapshot together with the disabled set, BEFORE any slow
  // discovery. Keys are model ids; absent id = generation 0.
  let generations = {};
  try {
    const adapter = await getAdapter();
    generations = getAllModelGenerationsTx(adapter, storageAlias);
  } catch { /* snapshot best-effort: sweep falls back to per-model reads */ }

  const byId = new Map();
  const add = (model, source) => {
    const id = model?.id;
    if (!id || disabled.has(id)) return;
    const existing = byId.get(id);
    if (existing) {
      if (!existing.shadowedSources?.includes(source)) {
        existing.shadowedSources = [...(existing.shadowedSources || []), source];
      }
      return;
    }
    byId.set(id, { id, type: model.type || model.kind || "llm", kind: kindOf(model), source });
  };

  for (const model of await getCustomModels()) {
    if (model?.providerAlias === storageAlias) add(model, "custom");
  }
  for (const model of getModelsByProviderId(providerId)) {
    add(model, "builtin");
  }

  const wantsLive = LIVE_CATALOG_PROVIDERS.has(providerId)
    || isOpenAICompatibleProvider(providerId)
    || isAnthropicCompatibleProvider(providerId);
  if (wantsLive) {
    try {
      const live = await fetchLiveModels(providerId);
      for (const model of live.models || []) add(model, "live");
    } catch {
      // No live list reachable right now — builtin+custom still sweep.
    }
  }

  return { storageAlias, models: [...byId.values()], generations };
}
