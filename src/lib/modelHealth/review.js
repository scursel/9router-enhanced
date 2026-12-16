// User decisions on sweep `review` entries ("needs your review").
//
// A review entry is a model a sweep flagged as probably discontinued /
// probably not in plan WITHOUT an allowlisted signature proof. Automatic
// action never touches it; only the user's explicit Remove / Disable /
// Dismiss does — applied here through the same lease-guarded single
// transaction as a sweep apply (applySweepActions), so tombstones,
// disabled-list writes and combo pruning (skip-if-emptied) behave
// identically. The entry is removed by the same transaction.
//
// Entries are keyed by (id, type): deciding one type never touches the
// other type's entry or record.
import { randomUUID } from "node:crypto";
import {
  getAdapter, getReviewEntries, acquireProviderLease, releaseProviderLease, getCustomModelTx,
} from "@/lib/db/index.js";
import { resolveStorageAlias } from "@/lib/modelImport/candidates.js";
import { applySweepActions } from "./apply.js";
import { LEASE_TTL_MS } from "./constants.js";

const VALID_ACTIONS = new Set(["remove", "disable", "dismiss"]);

const summaryOf = (applyResult) => ({
  removed: (applyResult.removed || []).map((a) => a.id),
  disabled: (applyResult.disabled || []).map((a) => a.id),
  combosChanged: applyResult.combosChanged || [],
  combosSkipped: applyResult.combosSkipped || [],
  aliasesRemoved: applyResult.aliasesRemoved || [],
  revalidationDropped: applyResult.revalidationDropped || [],
});

/**
 * @param {{ providerId: string, modelId: string, type?: string,
 *   action: "remove"|"disable"|"dismiss", signal?: AbortSignal|null }} input
 * @returns {Promise<{ status: "ok"|"invalid"|"not_found"|"busy"|"cancelled"|"lease_lost", ... }>}
 */
export async function decideReviewEntry({ providerId, modelId, type = "llm", action, signal = null } = {}) {
  const modelType = typeof type === "string" && type !== "" ? type : "llm";
  if (!providerId || typeof modelId !== "string" || modelId === "" || !VALID_ACTIONS.has(action)) {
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

    if (action === "dismiss") {
      const out = await applySweepActions({
        providerId, storageAlias, leaseOwner: owner, actions: [],
        review: { alias: storageAlias, entries: remaining },
        signal,
      });
      if (out.status === "cancelled") return { status: "cancelled" };
      if (out.status === "lease_lost") return { status: "lease_lost" };
      return { status: "ok", ...summaryOf(out) };
    }

    // Source resolution against the live DB: a custom record of this exact
    // (id, type) is deleted on remove; anything else is a catalog/live copy
    // suppressed via the disabled list (apply handles both).
    let source = "builtin";
    let shadowedSources = [];
    try {
      const adapter = await getAdapter();
      adapter.transaction(() => {
        if (getCustomModelTx(adapter, storageAlias, modelId, modelType)) {
          source = "custom";
          // A builtin/live copy shadowed by the custom record would
          // resurface once deleted — tell apply to keep it suppressed.
          shadowedSources = ["builtin", "live"];
        }
      });
    } catch { /* fall back to builtin handling below */ }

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
        generation: null,
      }],
      review: { alias: storageAlias, entries: remaining },
      signal,
    });
    if (out.status === "cancelled") return { status: "cancelled" };
    if (out.status === "lease_lost") return { status: "lease_lost" };
    return { status: "ok", ...summaryOf(out) };
  } finally {
    try { await releaseProviderLease(providerId, owner); } catch { /* best-effort */ }
  }
}
