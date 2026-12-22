// Read side of the model catalog synced from models.dev.
//
// The file is the source of truth; the only thing held in memory is a parsed
// copy dropped as soon as the file's mtime changes. getCapabilitiesForModel is
// synchronous and runs per request, so the hot path is one stat (~1us) and the
// parse (~0.1ms on a ~18KB file) only reruns after a sync.

import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "@/lib/dataDir.js";

export const CATALOG_FILE = path.join(DATA_DIR, "model-catalog.json");
// Trimmed upstream catalog, read by the add-models skill (not by the router).
export const CATALOG_RAW_FILE = path.join(DATA_DIR, "model-catalog-raw.json");

// Older versions are rebuilt even when the upstream ETag is unchanged; v3 also
// carries the per-provider list prices read by pricingRepo. v4 forces a rebuild
// so the muse→meta PROVIDER_ALIASES mapping populates the Muse limits/modalities
// (a mapping change is invisible to a 304 — the upstream bytes did not change).
export const CATALOG_VERSION = 4;

const EMPTY = { models: {}, providers: {}, costs: {}, prices: {}, lifecycle: {} };
const STAT_TTL_MS = 5000;
const TEST_CACHE_MTIME = -2; // sentinel: skip disk reload (see __setCatalogCacheForTests)
let cache = EMPTY;
let cachedMtime = -1;
let lastCheckedAt = 0;

// "zai-org/GLM-4.6V:free" -> "glm-4.6v"
function baseId(model) {
  if (!model) return "";
  const withoutVendor = model.includes("/") ? model.split("/").pop() : model;
  return withoutVendor.toLowerCase().split(":")[0];
}

function load() {
  if (cachedMtime === TEST_CACHE_MTIME) return cache;
  const now = Date.now();
  if (lastCheckedAt > 0 && now - lastCheckedAt < STAT_TTL_MS) {
    return cache;
  }
  lastCheckedAt = now;
  let mtime;
  try {
    mtime = fs.statSync(CATALOG_FILE).mtimeMs;
  } catch {
    cache = EMPTY;
    cachedMtime = -1;
    return cache;
  }
  if (mtime === cachedMtime) return cache;

  cachedMtime = mtime;
  try {
    const parsed = JSON.parse(fs.readFileSync(CATALOG_FILE, "utf8"));
    cache = {
      models: parsed?.models || {},
      providers: parsed?.providers || {},
      costs: parsed?.costs || {},
      prices: parsed?.prices || {},
      // Absent in files written before T-D — treated as "feed knows nothing",
      // which is exactly the pre-lifecycle behaviour.
      lifecycle: parsed?.lifecycle || {},
    };
  } catch {
    cache = EMPTY;
  }
  return cache;
}

// Modalities are recorded per gateway upstream, and gateways disagree about the
// same weights — some do not proxy images at all — so the key is provider +
// model, in the local provider id space, exactly like the limits below. Keying
// by model id alone made short ids collide across vendors: "auto", "free" and
// "efficient" are router modes in one catalog and model names in another, and a
// request to the router mode inherited a stranger's vision.
export function getCatalogModalities(provider, model) {
  if (!provider) return null;
  return load().models[`${provider}:${baseId(model)}`] || null;
}

// Local capability overlay: measured limits and explicit capability switches
// for models the synced catalog cannot know (self-hosted GGUF slots, custom
// OpenAI-compatible nodes). Catalog sync rewrites model-catalog.json and never
// touches this file. Shape: { providers: { <alias>: { <model>: { ...caps } } } }.
// Only explicit, well-typed keys count; an absent key leaves the default alone.
export const LOCAL_CAPABILITY_OVERRIDE_FILE = path.join(DATA_DIR, "capability-overrides.json");

let localCache = null;
let localMtime = -1;

function loadLocalOverrides() {
  let mtime;
  try {
    mtime = fs.statSync(LOCAL_CAPABILITY_OVERRIDE_FILE).mtimeMs;
  } catch {
    localCache = null;
    localMtime = -1;
    return null;
  }
  if (mtime === localMtime) return localCache;

  localMtime = mtime;
  try {
    const parsed = JSON.parse(fs.readFileSync(LOCAL_CAPABILITY_OVERRIDE_FILE, "utf8"));
    localCache = parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    localCache = null;
  }
  return localCache;
}

function lookupByProvider(table, provider, model) {
  if (!provider || !table || typeof table !== "object") return null;
  const byProvider = table[provider];
  if (!byProvider || typeof byProvider !== "object") return null;
  return byProvider[model] || byProvider[baseId(model)] || null;
}

function positive(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function getLocalCapabilityOverride(provider, model) {
  const hit = lookupByProvider(loadLocalOverrides()?.providers, provider, model);
  if (!hit || typeof hit !== "object") return null;

  const out = {};
  const contextWindow = positive(hit.contextWindow);
  const maxOutput = positive(hit.maxOutput);
  if (contextWindow != null) out.contextWindow = contextWindow;
  if (maxOutput != null) out.maxOutput = maxOutput;
  if (typeof hit.tools === "boolean") out.tools = hit.tools;
  if (typeof hit.reasoning === "boolean") out.reasoning = hit.reasoning;
  if (hit.thinkingFormat === null || typeof hit.thinkingFormat === "string") out.thinkingFormat = hit.thinkingFormat;
  return Object.keys(out).length ? out : null;
}

// Context and output limits are a property of the gateway too: each one
// truncates differently, so these stay keyed by provider + model.
// The local overlay wins over the models.dev delta, and a measured local
// context caps any larger output: a slot cannot emit more than it holds.
export function getCatalogLimits(provider, model) {
  const catalog = lookupByProvider(load().providers, provider, model);
  const local = getLocalCapabilityOverride(provider, model);
  if (!local) return catalog;

  const merged = { ...(catalog || {}), ...local };
  if (local.contextWindow != null && merged.maxOutput > local.contextWindow) {
    merged.maxOutput = local.contextWindow;
  }
  return merged;
}

// Tier precedence #2: per-model cost from models.dev, keyed by 9router
// provider + base model id. Only consulted when the account's own /models
// listing left the tier unknown — never overrides provider-reported prices.
//
// When the provider itself has no cost row, fall back to the OpenRouter index
// (same base id). That keeps gateway/reseller models priced consistently.
export function getCatalogCost(provider, model) {
  const costs = load().costs || {};
  const byProvider = provider && costs[provider];
  if (byProvider) {
    const hit = byProvider[model] || byProvider[baseId(model)];
    if (hit) return hit;
  }
  if (provider === "openrouter") return null;
  const openrouter = costs.openrouter;
  if (!openrouter) return null;
  return openrouter[model] || openrouter[baseId(model)] || null;
}

// models.dev lifecycle: `model.status` (schema today: alpha|beta|deprecated).
// Normalized so the writers' synonyms collapse to one vocabulary the consumers
// compare against. Unknown future words pass through lowercased — they can
// only ever annotate, never hide: hiding requires an explicit retired synonym.
const LIFECYCLE_SYNONYMS = {
  retired: "retired", eol: "retired", "end-of-life": "retired", end_of_life: "retired",
  shutdown: "retired", sunset: "retired",
  deprecated: "deprecated", deprecating: "deprecated",
  alpha: "alpha", experimental: "alpha",
  beta: "beta", preview: "beta",
};

export function normalizeLifecycleStatus(status) {
  if (typeof status !== "string") return null;
  const value = status.trim().toLowerCase();
  if (!value) return null;
  return LIFECYCLE_SYNONYMS[value] || value;
}

// Lifecycle is a property of the model, not of the gateway that serves it —
// when the provider itself has no status row, fall back to the OpenRouter
// index (same base id), exactly like getCatalogCost. The caller decides what
// a hit means; hiding additionally requires the absence of live account
// evidence (docs/MODEL_SYNC_CATALOG.md — an account catalogue beats the feed).
export function getCatalogLifecycle(provider, model) {
  const lifecycle = load().lifecycle || {};
  const pick = (byProvider) => {
    if (!byProvider) return null;
    const raw = byProvider[model] !== undefined ? byProvider[model] : byProvider[baseId(model)];
    return normalizeLifecycleStatus(raw);
  };
  if (provider) {
    const hit = pick(lifecycle[provider]);
    if (hit) return hit;
  }
  if (provider === "openrouter") return null;
  return pick(lifecycle.openrouter);
}

// List price published upstream for this provider + model, in the same shape as
// MODEL_PRICING. Server only (pricingRepo); null when the catalog has none.
export function getCatalogPricing(provider, model) {
  if (!provider || !model) return null;
  return load().prices[`${provider}:${baseId(model)}`] || null;
}

// Force a re-read on the next lookup (called right after a sync writes the file).
export function invalidateCatalog() {
  cachedMtime = -1;
  localMtime = -1;
  lastCheckedAt = 0;
}

// Test-only: inject a parsed catalog without touching disk.
export function __setCatalogCacheForTests(next) {
  cache = next && typeof next === "object"
    ? {
      models: next.models || {},
      providers: next.providers || {},
      costs: next.costs || {},
      lifecycle: next.lifecycle || {},
    }
    : EMPTY;
  cachedMtime = TEST_CACHE_MTIME;
}

// Hand the reader to capabilities.js. That module is bundled into the browser
// too, so it cannot import this file directly — the server pushes it in.
export async function installCatalogSource() {
  const { setCatalogSource } = await import("./capabilities.js");
  setCatalogSource({ getModalities: getCatalogModalities, getLimits: getCatalogLimits });
}
