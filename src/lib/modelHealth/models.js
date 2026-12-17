// Which models a sweep tests for a provider: built-ins + the user's custom
// (imported) records, minus disabled models. Deduped by (id, type): custom
// wins over builtin for the same id+type; a dropped builtin copy is
// recorded in shadowedSources. A second CUSTOM type with the same id is a
// distinct record with its own identity.
//
// No live /models discovery here: the sweep only tests models the user
// already has, and makes no credentialed catalog calls of its own (a
// live-only model the user never imported is not theirs to review).
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import {
  getCustomModels, getDisabledByProvider, getAdapter, getAllModelGenerationsTx,
} from "@/lib/db/index.js";
import { resolveStorageAlias } from "@/lib/modelImport/candidates.js";

export { resolveStorageAlias };

function kindOf(model) {
  return model?.kind || model?.type || "llm";
}

export async function listModelsToTest(providerId) {
  const storageAlias = resolveStorageAlias(providerId);
  const disabled = new Set(await getDisabledByProvider(storageAlias));

  // Generation snapshot together with the disabled set, before probing.
  // Keys are model ids; absent id = generation 0.
  let generations = {};
  try {
    const adapter = await getAdapter();
    generations = getAllModelGenerationsTx(adapter, storageAlias);
  } catch { /* snapshot best-effort: sweep falls back to per-model reads */ }

  const byKey = new Map();
  const add = (model, source) => {
    const id = model?.id;
    if (!id || disabled.has(id)) return;
    const type = model.type || model.kind || "llm";
    const key = `${id}\u0000${type}`;
    const existing = byKey.get(key);
    if (existing) {
      // Only builtin catalog copies are shadowed. A custom record with the
      // same id but a different type has a different key and keeps its
      // own entry above.
      if (source === "builtin"
        && !existing.shadowedSources?.includes(source)) {
        existing.shadowedSources = [...(existing.shadowedSources || []), source];
      }
      return;
    }
    byKey.set(key, { id, type, kind: kindOf(model), source });
  };

  for (const model of await getCustomModels()) {
    if (model?.providerAlias === storageAlias) add(model, "custom");
  }
  for (const model of getModelsByProviderId(providerId)) {
    add(model, "builtin");
  }

  return { storageAlias, models: [...byKey.values()], generations };
}
