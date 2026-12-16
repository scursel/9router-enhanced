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
import { resolveStorageAlias } from "@/lib/modelImport/candidates.js";
import {
  AI_PROVIDERS, resolveProviderId,
  isOpenAICompatibleProvider, isAnthropicCompatibleProvider,
} from "@/shared/constants/providers.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { applySweepActions } from "./apply.js";
import { LEASE_TTL_MS } from "./constants.js";

const VALID_ACTIONS = new Set(["remove", "disable", "dismiss"]);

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
 * @param {{ providerId: string, modelId: string, type: string,
 *   action: "remove"|"disable"|"dismiss", signal?: AbortSignal|null }} input
 * @returns {Promise<{ status: "ok"|"invalid"|"not_found"|"changed"|"conflict"|"busy"|"cancelled"|"lease_lost", ... }>}
 */
export async function decideReviewEntry({ providerId, modelId, type, action, signal = null } = {}) {
  // Exact type required — no silent "llm" default for malformed input.
  const modelType = typeof type === "string" && type !== "" ? type : null;
  if (!isCanonicalProviderId(providerId)
    || typeof modelId !== "string" || modelId === "" || modelType === null
    || !VALID_ACTIONS.has(action)) {
    return { status: "invalid" };
  }
  const storageAlias = resolveStorageAlias(providerId);
  const owner = `health-review:${randomUUID()}`;
  const acquired = await acquireProviderLease(providerId, owner, LEASE_TTL_MS);
  if (!acquired) return { status: "busy" };
  try {
    if (signal?.aborted) return { status: "cancelled" };
    const entries = await getReviewEntries(storageAlias);
    const entry = entries.find((e) => e.id === modelId && (e.type || "llm") === modelType);
    if (!entry) return { status: "not_found" };
    const remaining = entries.filter((e) => !(e.id === modelId && (e.type || "llm") === modelType));
    const reviewPayload = {
      alias: storageAlias,
      entries: remaining,
      expectEntry: { id: modelId, type: modelType },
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
 * "Apply all suggestions": every pending entry gets its suggested action —
 * possibly_not_in_plan → disable, possibly_discontinued → remove — each
 * through decideReviewEntry (own lease, own transaction, same
 * revalidation). Sequential; stops on cancel/busy. Entries refused as
 * changed/conflict stay pending and are reported.
 *
 * @returns {Promise<{ status: "ok"|"invalid"|"busy"|"cancelled", results?: Array<{ id, type, action, status }> }>}
 */
export async function decideAllReviewEntries({ providerId, signal = null } = {}) {
  if (!isCanonicalProviderId(providerId)) return { status: "invalid" };
  const storageAlias = resolveStorageAlias(providerId);
  const entries = await getReviewEntries(storageAlias);
  const results = [];
  for (const entry of entries) {
    if (signal?.aborted) return { status: "cancelled", results };
    const action = entry.reasonCode === "possibly_not_in_plan" ? "disable" : "remove";
    const type = entry.type || "llm";
    const out = await decideReviewEntry({ providerId, modelId: entry.id, type, action, signal });
    results.push({ id: entry.id, type, action, status: out.status });
    if (out.status === "cancelled") return { status: "cancelled", results };
    if (out.status === "busy") return { status: "busy", results };
  }
  return { status: "ok", results };
}
