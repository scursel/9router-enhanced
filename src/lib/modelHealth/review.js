// User decisions on sweep `review` entries ("needs your review").
//
// A review entry is a model a sweep flagged as probably discontinued /
// probably not in plan. The sweep never acts on its own; only the user's
// explicit Remove / Disable / Dismiss does — applied here through the same lease-guarded single
// transaction as a sweep apply (applySweepActions), so tombstones,
// disabled-list writes and combo pruning (skip-if-emptied) behave
// identically. The entry is removed by the same transaction, and its
// presence is revalidated inside that transaction (expectEntry).
//
// Entries are keyed by (id, type): deciding one type never touches the
// other type's entry or record, and id-wide effects (disable, aliases,
// combos) require every sibling type of the id to be absent — see
// idWideConfirmed below.
import { randomUUID } from "node:crypto";
import {
  getAdapter, getReviewEntries, acquireProviderLease, releaseProviderLease,
  getCustomModelTx, getModelGenerationTx, getCustomModels,
} from "@/lib/db/index.js";
import { resolveStorageAlias, fetchLiveModels } from "@/lib/modelImport/candidates.js";
import { LIVE_CATALOG_PROVIDERS } from "@/shared/utils/importProviderModels.js";
import {
  AI_PROVIDERS, resolveProviderId,
  isOpenAICompatibleProvider, isAnthropicCompatibleProvider,
} from "@/shared/constants/providers.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { applySweepActions } from "./apply.js";
import { LEASE_TTL_MS } from "./constants.js";

const VALID_ACTIONS = new Set(["remove", "disable", "dismiss"]);

// Upper bound for one "apply all" selection (the UI sends what it shows).
export const MAX_APPLY_ALL_ENTRIES = 500;

function hasLiveCatalog(canonicalId) {
  return LIVE_CATALOG_PROVIDERS.has(canonicalId)
    || isOpenAICompatibleProvider(canonicalId)
    || isAnthropicCompatibleProvider(canonicalId);
}

/**
 * Canonical provider ids only: a registered provider id (AI_PROVIDERS
 * key) or a compatible-node id. Display/storage aliases like "cx"
 * (codex) are rejected — they share another provider's storage while
 * taking leases under a different key.
 */
export function isCanonicalProviderId(providerId) {
  if (typeof providerId !== "string" || providerId === "") return false;
  if (Object.hasOwn(AI_PROVIDERS, providerId)) return true;
  return isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);
}

const summaryOf = (applyResult) => ({
  removed: (applyResult.removed || []).map((a) => a.id),
  disabled: (applyResult.disabled || []).map((a) => a.id),
  combosChanged: applyResult.combosChanged || [],
  combosSkipped: applyResult.combosSkipped || [],
  aliasesRemoved: applyResult.aliasesRemoved || [],
  revalidationDropped: applyResult.revalidationDropped || [],
});

/**
 * `at` is the entry timestamp the user saw: a suggestion refreshed by a
 * later sweep (different `at`) is refused as "changed" instead of being
 * applied in place of the one on screen.
 *
 * @param {{ providerId: string, modelId: string, type: string, at: string,
 *   action: "remove"|"disable"|"dismiss", signal?: AbortSignal|null }} input
 * @returns {Promise<{ status: "ok"|"invalid"|"not_found"|"changed"|"conflict"|"unverifiable"|"busy"|"cancelled"|"lease_lost", ... }>}
 */
export async function decideReviewEntry({ providerId, modelId, type, at, action, signal = null, deps = {} } = {}) {
  // Exact type required — no silent "llm" default for malformed input.
  const modelType = typeof type === "string" && type !== "" ? type : null;
  if (!isCanonicalProviderId(providerId)
    || typeof modelId !== "string" || modelId === "" || modelType === null
    || typeof at !== "string" || at === ""
    || !VALID_ACTIONS.has(action)) {
    return { status: "invalid" };
  }
  const loadLiveModels = deps.fetchLiveModels || fetchLiveModels;
  const storageAlias = resolveStorageAlias(providerId);
  const owner = `health-review:${randomUUID()}`;
  const acquired = await acquireProviderLease(providerId, owner, LEASE_TTL_MS);
  if (!acquired) return { status: "busy" };
  try {
    if (signal?.aborted) return { status: "cancelled" };
    const entries = await getReviewEntries(storageAlias);
    const entry = entries.find((e) => e.id === modelId && (e.type || "llm") === modelType);
    if (!entry) return { status: "not_found" };
    if (entry.at !== at) return { status: "changed" };
    const remaining = entries.filter((e) => !(e.id === modelId && (e.type || "llm") === modelType));
    const reviewPayload = {
      alias: storageAlias,
      entries: remaining,
      expectEntry: { id: modelId, type: modelType, at },
    };

    if (action === "dismiss") {
      const out = await applySweepActions({
        providerId, storageAlias, leaseOwner: owner, actions: [],
        review: reviewPayload,
        signal,
      });
      if (out.status === "cancelled") return { status: "cancelled" };
      if (out.status === "lease_lost") return { status: "lease_lost" };
      if (out.status === "review_stale") return { status: "not_found" };
      return { status: "ok", ...summaryOf(out) };
    }

    // Source/shadow/generation capture (generation revalidated inside
    // the apply transaction). Source resolution: a custom record of
    // this exact (id, type) is deleted on remove; anything else is a
    // catalog/live copy suppressed via the disabled list (apply
    // handles both). Shadowed sources are claimed ONLY when the
    // builtin catalog really carries this (id, type) — never assumed.
    const canonicalId = resolveProviderId(providerId);
    let source = "builtin";
    let shadowedSources = [];
    // The generation recorded when the sweep tested the model: a model
    // re-imported / replaced since then fails revalidation in apply and
    // the decision is refused. Legacy entries without one fall back to
    // the current generation (disabled/tombstone/custom checks still run).
    let generation = Number.isInteger(entry.generation) ? entry.generation : null;
    try {
      const adapter = await getAdapter();
      adapter.transaction(() => {
        if (getCustomModelTx(adapter, storageAlias, modelId, modelType)) {
          source = "custom";
        }
        if (generation === null) generation = getModelGenerationTx(adapter, storageAlias, modelId);
      });
    } catch {
      // Fail closed: without a reliable read we cannot tell what we would
      // be removing.
      return { status: "changed" };
    }
    try {
      const builtinModels = getModelsByProviderId(canonicalId);
      if (builtinModels.some((m) => m?.id === modelId && (m.type || m.kind || "llm") === modelType)) {
        shadowedSources = ["builtin"];
      }
    } catch { /* registry read best-effort */ }

    // Id-wide safety: any sibling type of this id (builtin catalog or
    // custom records) that is not part of this decision blocks the
    // id-wide effects in apply (per-type delete still proceeds).
    const siblingTypes = new Set();
    let siblingLookupFailed = false;
    try {
      for (const m of getModelsByProviderId(canonicalId)) {
        if (m?.id === modelId) siblingTypes.add(m.type || m.kind || "llm");
      }
    } catch { siblingLookupFailed = true; }
    try {
      for (const m of await getCustomModels()) {
        if (m?.providerAlias === storageAlias && m?.id === modelId) {
          siblingTypes.add(m.type || "llm");
        }
      }
    } catch { siblingLookupFailed = true; }
    // Providers with a live catalog (cursor/zed/qoder, compatible nodes)
    // can serve models the user never imported. Those copies are not in
    // the registry or the custom records, so the decision reads the live
    // list once, now: a live sibling type blocks id-wide effects, and a
    // live copy of this exact (id, type) is shadowed by the custom record
    // and must stay suppressed after a remove. An unreachable or empty
    // live list refuses the decision (nothing is applied).
    if (hasLiveCatalog(canonicalId)) {
      let live;
      try {
        live = await loadLiveModels(canonicalId);
      } catch {
        return { status: "unverifiable" };
      }
      const liveModels = Array.isArray(live?.models) ? live.models : [];
      if (live?.warningCode || liveModels.length === 0) return { status: "unverifiable" };
      if (signal?.aborted) return { status: "cancelled" };
      for (const m of liveModels) {
        if (m?.id !== modelId) continue;
        const liveType = m.type || m.kind || "llm";
        siblingTypes.add(liveType);
        if (liveType === modelType && !shadowedSources.includes("live")) {
          shadowedSources = [...shadowedSources, "live"];
        }
      }
    }
    siblingTypes.delete(modelType);
    // Fail closed: an unreadable sibling set never authorizes id-wide
    // effects (apply then refuses the decision as a conflict).
    const idWideConfirmed = !siblingLookupFailed && siblingTypes.size === 0;

    const out = await applySweepActions({
      providerId, storageAlias, leaseOwner: owner,
      actions: [{
        id: modelId,
        type: modelType,
        source,
        shadowedSources,
        action,
        reasonCode: entry.reasonCode,
        status: entry.status ?? null,
        generation,
        idWideConfirmed,
      }],
      review: reviewPayload,
      signal,
    });
    if (out.status === "cancelled") return { status: "cancelled" };
    if (out.status === "lease_lost") return { status: "lease_lost" };
    if (out.status === "review_stale") return { status: "not_found" };
    if (out.status === "review_changed") return { status: "changed" };
    if (out.status === "review_conflict") return { status: "conflict" };
    return { status: "ok", ...summaryOf(out) };
  } finally {
    try { await releaseProviderLease(providerId, owner); } catch { /* best-effort */ }
  }
}

/**
 * "Apply all suggestions" for exactly the entries the user saw: `entries`
 * is the list the dashboard displayed ({ id, type, at }). Each selected
 * entry gets its suggested action — possibly_not_in_plan → disable,
 * possibly_discontinued → remove — through decideReviewEntry (own lease,
 * own transaction, same revalidation, same `at` check). Entries added or
 * refreshed after the page loaded are never applied. Sequential; stops on
 * cancel/busy. Refused entries stay pending and are reported.
 *
 * @returns {Promise<{ status: "ok"|"invalid"|"busy"|"cancelled", results?: Array<{ id, type, action, status }> }>}
 */
export async function decideAllReviewEntries({ providerId, entries: selection, signal = null, deps = {} } = {}) {
  if (!isCanonicalProviderId(providerId)) return { status: "invalid" };
  if (!Array.isArray(selection) || selection.length === 0 || selection.length > MAX_APPLY_ALL_ENTRIES) {
    return { status: "invalid" };
  }
  const wanted = [];
  const seen = new Set();
  for (const sel of selection) {
    const id = sel?.id;
    const type = sel?.type;
    const at = sel?.at;
    if (typeof id !== "string" || id === "" || typeof type !== "string" || type === ""
      || typeof at !== "string" || at === "") {
      return { status: "invalid" };
    }
    const key = `${id}\u0000${type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    wanted.push({ id, type, at });
  }
  const storageAlias = resolveStorageAlias(providerId);
  const current = await getReviewEntries(storageAlias);
  const results = [];
  for (const sel of wanted) {
    if (signal?.aborted) return { status: "cancelled", results };
    const entry = current.find((e) => e.id === sel.id && (e.type || "llm") === sel.type);
    if (!entry) {
      results.push({ id: sel.id, type: sel.type, action: null, status: "not_found" });
      continue;
    }
    const action = entry.reasonCode === "possibly_not_in_plan" ? "disable" : "remove";
    if (entry.at !== sel.at) {
      results.push({ id: sel.id, type: sel.type, action, status: "changed" });
      continue;
    }
    const out = await decideReviewEntry({
      providerId, modelId: sel.id, type: sel.type, at: sel.at, action, signal, deps,
    });
    results.push({ id: sel.id, type: sel.type, action, status: out.status });
    if (out.status === "cancelled") return { status: "cancelled", results };
    if (out.status === "busy") return { status: "busy", results };
  }
  return { status: "ok", results };
}
