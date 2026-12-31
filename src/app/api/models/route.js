import { NextResponse } from "next/server";
import { getModelAliases, setModelAlias, getCustomModels } from "@/models";
import { getModelMeta } from "@/lib/db/index.js";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { createDisabledModelCheck } from "@/shared/utils/disabledModels";
import { fetchOpencodeLiveModels, openCodeFreeLimits } from "@/app/api/providers/suggested-models/filters.js";
import openCode from "open-sse/providers/registry/opencode.js";
import { AI_MODELS } from "@/shared/constants/models";
import { getProviderAlias, ALIAS_TO_ID } from "@/shared/constants/providers";
import { lookupModelCapabilities } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";

// Facts measured at the provider (import picker / Detect button) beat the
// name-based estimate; the *Source fields tell the dashboard which is which:
// "provider" | "tested" (measured), "catalog" (known table), "estimated" (pattern guess).
// `looked` is one lookupModelCapabilities result — do not call hasKnown* here
// (that would re-walk the catalog for every model on GET /api/models).
function withMeasuredFacts(caps, meta, looked) {
  const out = { ...caps };
  if (Number.isFinite(meta?.contextWindow) && meta.contextWindow > 0) {
    out.contextWindow = meta.contextWindow;
    out.contextSource = meta.contextSource || "provider";
  } else {
    out.contextSource = looked?.contextLimitsKnown ? "catalog" : "estimated";
  }
  if (Number.isFinite(meta?.maxOutput) && meta.maxOutput > 0) {
    out.maxOutput = meta.maxOutput;
    out.maxOutputSource = meta.maxOutputSource || "provider";
  } else {
    out.maxOutputSource = looked?.outputLimitsKnown ? "catalog" : "estimated";
  }
  if (typeof meta?.reasoning === "boolean") {
    out.reasoning = meta.reasoning;
    out.reasoningSource = meta.reasoningSource || "provider";
  } else {
    out.reasoningSource = "catalog";
  }
  return out;
}

// GET /api/models - Get models with aliases
export async function GET() {
  try {
    const modelAliases = await getModelAliases();
    const isDisabled = createDisabledModelCheck(await getDisabledModels());
    const meta = await getModelMeta();

    // Canonical map is {alias: "provider/model"}; invert it to render the alias per model
    const aliasByModel = {};
    for (const [alias, target] of Object.entries(modelAliases)) {
      if (typeof target === "string" && target.includes("/") && !(target in aliasByModel)) {
        aliasByModel[target] = alias;
      }
    }

    const freeAlias = getProviderAlias(openCode.id);
    const catalog = isDisabled(openCode.id, freeAlias, "*") ? null : await fetchOpencodeLiveModels();
    const live = new Map((catalog?.models || []).map((model) => [model.id, model]));
    const known = new Set(openCode.models.map((model) => model.id));
    const extra = [...live.values()].filter((model) => !known.has(model.id))
      .map(({ id, name }) => ({ provider: freeAlias, model: id, name }));
    const models = AI_MODELS.concat(extra)
      .filter((m) => {
        const alias = getProviderAlias(m.provider) || m.provider;
        return !isDisabled(m.provider === openCode.alias ? openCode.id : m.provider, alias, m.model);
      })
      .map((m) => {
        const fullModel = `${m.provider}/${m.model}`;
        const providerAlias = getProviderAlias(m.provider) || m.provider;
        const routedModel = `${providerAlias}/${m.model}`;
        const isFree = m.provider === openCode.alias;
        const capProvider = isFree ? openCode.id : m.provider;
        const looked = lookupModelCapabilities(capProvider, m.model);
        const c = (isFree && live.get(m.model)?.capabilities) || looked.caps;
        const thinkingLevels = getThinkingLevels(capProvider, m.model);
        return {
          ...m,
          fullModel,
          routedModel,
          alias: aliasByModel[routedModel] || aliasByModel[fullModel] || m.model,
          // Same per-model set /v1/models already publishes, so CLI-tool cards can
          // seed thinking levels instead of guessing them (Pi, opencode).
          ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
          caps: {
            ...withMeasuredFacts({
              vision: c.vision,
              search: c.search,
              reasoning: c.reasoning,
              contextWindow: c.contextWindow,
              maxOutput: c.maxOutput,
            }, meta[`${providerAlias}|${m.model}`] || meta[`${m.provider}|${m.model}`], looked),
            ...(isFree && openCodeFreeLimits(m.model, live.get(m.model))),
          },
        };
      });

    // Custom models ride along; their stored caps override the name heuristic.
    // A custom row whose provider alias routes to an already-listed model is a
    // pure shadow: the real entry wins (and is listed first), but this row would
    // land later with the same routedModel key and the client's last-write-wins
    // map then serves its thinner caps (a pre-registry "add custom model" row
    // stores {vision, reasoning} only — no contextWindow). Drop the shadow and
    // resolve the survivors' provider id, not the UI alias: the capability
    // tables are keyed by provider id, and an alias like `ocg` misses the
    // provider-scoped entries and falls back to the generic patterns.
    const seenFull = new Set(models.map((m) => m.fullModel));
    const seenRouted = new Set(models.map((m) => m.routedModel));
    const customModels = (await getCustomModels()).filter((m) => {
      if (!m?.id || (m.kind || m.type || "llm") !== "llm") return false;
      const providerId = ALIAS_TO_ID[m.providerAlias] || m.providerAlias;
      if (isDisabled(providerId, getProviderAlias(providerId), m.id)) return false;
      if (providerId === openCode.id && seenRouted.has(`${freeAlias}/${m.id}`)) return false;
      if (seenRouted.has(`${m.providerAlias}/${m.id}`)) return false;
      return !seenFull.has(`${m.providerAlias}/${m.id}`);
    });
    for (const m of customModels) {
      const fullModel = `${m.providerAlias}/${m.id}`;
      const providerId = ALIAS_TO_ID[m.providerAlias] || m.providerAlias;
      const looked = lookupModelCapabilities(providerId, m.id);
      const c = looked.caps;
      const thinkingLevels = getThinkingLevels(providerId, m.id);
      models.push({
        provider: m.providerAlias,
        model: m.id,
        name: m.name || m.id,
        fullModel,
        routedModel: fullModel,
        alias: aliasByModel[fullModel] || m.id,
        ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
        caps: {
          ...withMeasuredFacts({
            vision: c.vision,
            search: c.search,
            reasoning: c.reasoning,
            contextWindow: c.contextWindow,
            maxOutput: c.maxOutput,
            ...(m.caps || {}),
          }, meta[`${m.providerAlias}|${m.id}`], looked),
          ...(providerId === openCode.id && openCodeFreeLimits(m.id, live.get(m.id))),
        },
      });
    }

    return NextResponse.json({ models });
  } catch (error) {
    console.log("Error fetching models:", error);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}

// PUT /api/models - Update model alias
export async function PUT(request) {
  try {
    const body = await request.json();
    const { model, alias } = body;

    if (!model || !alias) {
      return NextResponse.json({ error: "Model and alias required" }, { status: 400 });
    }

    const modelAliases = await getModelAliases();

    // Check if alias already points to a different model (map: {alias: "provider/model"})
    const existingTarget = modelAliases[alias];
    if (existingTarget && existingTarget !== model) {
      return NextResponse.json({ error: "Alias already in use" }, { status: 400 });
    }

    // Update alias — canonical convention: key = alias, value = "provider/model"
    await setModelAlias(alias, model);

    return NextResponse.json({ success: true, model, alias });
  } catch (error) {
    console.log("Error updating alias:", error);
    return NextResponse.json({ error: "Failed to update alias" }, { status: 500 });
  }
}
