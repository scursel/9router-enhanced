// Apply sweep actions atomically: one synchronous DB transaction guarded by
// the provider lease. Revalidates each action's generation snapshot, then
// deletes/disables, tombstones, prunes aliases (remove only) and combos
// (never emptying one). Combo rotation is reset AFTER the commit, mirroring
// POST /api/combos/remove-model. A throw inside the transaction rolls back
// every write of this apply.
import { getAdapter } from "@/lib/db/index.js";
import {
  disableModelsTx,
  deleteCustomModelTx,
  getModelAliasesTx,
  deleteModelAliasesTx,
  removeModelFromCombosTx,
  addRemovedModelsTx,
  setSuspectsTx,
  setReviewEntriesTx,
  getReviewEntriesTx,
  isLeaseHeldTx,
  getModelGenerationTx,
  getProviderNodePrefixTx,
  hasCustomModelOfOtherTypeTx,
  getDisabledTx,
  getRemovedModelsTx,
  getCustomModelTx,
} from "@/lib/db/index.js";
import { modelCandidates } from "@/shared/utils/comboModelLinks.js";
import { getProviderAlias } from "@/shared/constants/providers.js";
import { resetComboRotation } from "open-sse/services/combo.js";

/**
 * @param {{ providerId: string, storageAlias: string, leaseOwner: string,
 *   actions: Array<{ id: string, type: string, source: "builtin"|"custom"|"live", action: "remove"|"disable", reasonCode: string, status: number|null, generation: number }>,
 *   suspects?: { alias: string, map: object },
 *   review?: { alias: string, entries: Array<object> },
 *   signal?: AbortSignal }} input
 */
export async function applySweepActions({ providerId, storageAlias, leaseOwner, actions = [], suspects, review, signal = null } = {}) {
  const db = await getAdapter();
  // Cancellation gate: an abort that landed while awaiting the adapter
  // (e.g. inside the sweep's applying callback) must never enter the
  // transaction. Checked after the await, immediately before the write.
  if (signal?.aborted) {
    return {
      removed: [], disabled: [], combosChanged: [], combosSkipped: [],
      aliasesRemoved: [], revalidationDropped: [], status: "cancelled",
    };
  }
  const displayAlias = getProviderAlias(providerId);

  let leaseLost = false;
  let reviewStale = false;
  let reviewChanged = false;
  let reviewConflict = false;
  let removed = [];
  let disabled = [];
  let combosChanged = [];
  let combosSkipped = [];
  let aliasesRemoved = [];
  let revalidationDropped = [];
  let reviewCount = null;

  db.transaction(() => {
    if (!isLeaseHeldTx(db, providerId, leaseOwner)) {
      leaseLost = true;
      return;
    }

    // Review decisions revalidate the reviewed entry INSIDE the write
    // transaction: if another decision already consumed it, abort the
    // whole apply before any write (no half-applied stale decision).
    if (review?.expectEntry) {
      const current = getReviewEntriesTx(db, review.alias);
      const stillThere = current.some(
        (e) => e.id === review.expectEntry.id && (e.type || "llm") === review.expectEntry.type
          && (review.expectEntry.at === undefined || e.at === review.expectEntry.at),
      );
      if (!stillThere) {
        reviewStale = true;
        return;
      }
    }

    // Revalidate first, inside the write transaction: drop anything whose
    // generation moved since the sweep snapshot (re-imported, re-enabled,
    // deleted, ... mid-sweep), anything disabled/tombstoned meanwhile,
    // and custom records that no longer exist.
    const disabledNow = new Set(getDisabledTx(db, storageAlias));
    // Tombstones are keyed by (id, type): one type's tombstone must not
    // block an action on the other type of the same id.
    const removedNow = new Set(
      (getRemovedModelsTx(db, storageAlias) || [])
        .filter((e) => e?.id)
        .map((e) => `${e.id}\u0000${e.type || "llm"}`),
    );
    const applied = [];
    for (const action of actions || []) {
      const actionType = action.type || "llm";
      // generation null = "current at apply time" (user-driven review
      // actions): only the disabled/tombstone/custom-presence checks apply.
      const stale = (action.generation != null
          && getModelGenerationTx(db, storageAlias, action.id) !== action.generation)
        || disabledNow.has(action.id)
        || removedNow.has(`${action.id}\u0000${actionType}`)
        || (action.source === "custom"
          && !getCustomModelTx(db, storageAlias, action.id, actionType));
      if (stale) {
        revalidationDropped.push(action.id);
      } else {
        applied.push(action);
      }
    }

    // Id-wide effects (disabled registry, alias deletion, combo
    // pruning) are only safe when every sibling type of the id is
    // confirmed for the same action. Sweep/review actions carry an
    // explicit idWideConfirmed flag (computed from the full listing);
    // without one, fall back to DB-visible sibling custom records.
    const wideById = new Map();
    for (const action of applied) {
      let wide;
      if (action.idWideConfirmed === false) wide = false;
      else if (action.idWideConfirmed === true) wide = true;
      else wide = !hasCustomModelOfOtherTypeTx(db, storageAlias, action.id, action.type || "llm");
      const prev = wideById.get(action.id);
      wideById.set(action.id, prev === undefined ? wide : (prev && wide));
    }

    // A user review decision is all-or-nothing and is refused BEFORE any
    // write when it cannot be applied exactly as shown: the model changed
    // since the sweep tested it (generation moved, disabled/tombstoned or
    // deleted meanwhile) → "changed"; or the action would need id-wide
    // effects while another type of the same id exists → "conflict". The
    // entry stays pending so the user sees the outcome and can re-test.
    if (review?.expectEntry && (actions || []).length > 0) {
      if (applied.length < actions.length) {
        reviewChanged = true;
        return;
      }
      for (const action of applied) {
        const perTypeOnly = action.action === "remove" && action.source === "custom";
        if (!perTypeOnly && wideById.get(action.id) !== true) {
          reviewConflict = true;
          return;
        }
      }
    }

    const aliasesMap = getModelAliasesTx(db);
    // Compatible nodes are referenced in combos by their configured prefix
    // (dashboard page resolves the same way) — include it before pruning.
    const nodePrefix = getProviderNodePrefixTx(db, providerId);
    const effectiveDisplayAlias = nodePrefix || displayAlias;
    // EVERY user alias pointing at this model (not just the first), plus
    // every name form the model may be stored under in combos.
    const candidatesFor = (action) => {
      const base = modelCandidates({
        modelId: action.id,
        providerId,
        providerStorageAlias: storageAlias,
        providerDisplayAlias: effectiveDisplayAlias,
        fullModel: `${storageAlias}/${action.id}`,
      });
      const baseSet = new Set(base);
      const aliasNames = Object.entries(aliasesMap)
        .filter(([, v]) => baseSet.has(v))
        .map(([name]) => name);
      return [...base, ...aliasNames];
    };

    const disableIds = [];
    const tombstones = [];
    const aliasNamesToDelete = new Set();

    for (const action of applied) {
      const wide = wideById.get(action.id) === true;
      if (action.action === "remove" && action.source === "custom") {
        // Per-type effect: deleting this (id, type) record (and its
        // type-scoped tombstone below) is always safe.
        deleteCustomModelTx(db, { providerAlias: storageAlias, id: action.id, type: action.type || "llm" });
        removed.push(action);
        // A same-id builtin/live catalog copy shadowed by the custom
        // record would become visible again once the record is gone —
        // disable the id so the catalog copy stays suppressed. That
        // disable is id-wide: only when every sibling type is
        // confirmed, and never while another custom type remains.
        const shadowsCatalog = (action.shadowedSources || []).some(
          (s) => s === "builtin" || s === "live",
        );
        const otherTypeRemains = hasCustomModelOfOtherTypeTx(
          db, storageAlias, action.id, action.type || "llm",
        );
        if (wide && shadowsCatalog && !otherTypeRemains) {
          disableIds.push(action.id);
        }
      } else if (!wide) {
        // Builtin/live remove and disable act through the id-wide
        // disabled registry — without sibling confirmation, drop and
        // report instead of disabling the other types too.
        revalidationDropped.push(action.id);
        continue;
      } else {
        // remove on builtin/live (no record to delete) and disable both
        // land in the disabled-models registry.
        disableIds.push(action.id);
        if (action.action === "remove") removed.push(action);
        else disabled.push(action);
      }
      tombstones.push({
        id: action.id,
        type: action.type || "llm",
        reason: action.action === "remove" ? "discontinued" : "not_in_plan",
      });
      if (action.action === "remove" && wide) {
        const candidates = new Set(candidatesFor(action));
        for (const [name, value] of Object.entries(aliasesMap)) {
          if (candidates.has(value)) aliasNamesToDelete.add(name);
        }
      }
    }

    if (disableIds.length > 0) disableModelsTx(db, storageAlias, disableIds);
    if (tombstones.length > 0) addRemovedModelsTx(db, storageAlias, tombstones);
    if (aliasNamesToDelete.size > 0) {
      aliasesRemoved = [...aliasNamesToDelete];
      deleteModelAliasesTx(db, aliasesRemoved);
    }

    // Combo pruning is id-wide (combos reference provider/model
    // strings): only ids confirmed across every sibling type prune.
    const wideApplied = applied.filter((a) => wideById.get(a.id) === true);
    if (wideApplied.length > 0) {
      const allCandidates = [...new Set(wideApplied.flatMap((a) => candidatesFor(a)))];
      const result = removeModelFromCombosTx(db, allCandidates, { skipIfEmptied: true });
      combosChanged = result.combos;
      combosSkipped = result.skipped;
    }

    // Suspects ride the same transaction (daily mode), written last so a
    // failure anywhere above still rolls the whole apply back.
    if (suspects) {
      setSuspectsTx(db, suspects.alias, suspects.map);
    }
    // Review entries likewise (same transaction — a rolled-back apply
    // never half-records a review list).
    if (review) {
      // A user decision only drops its own entry from the list as stored
      // NOW (inside this transaction): entries another writer added since
      // the decision started are never overwritten by an older snapshot.
      // A sweep likewise merges into the list as stored NOW: `merge` names
      // the keys it probed (manual runs supersede those) and its upserts,
      // so a decision committed meanwhile (possibly under another lease
      // key sharing this storage alias) is never undone.
      let nextEntries;
      if (review.expectEntry) {
        nextEntries = getReviewEntriesTx(db, review.alias).filter(
          (e) => !(e.id === review.expectEntry.id && (e.type || "llm") === review.expectEntry.type),
        );
      } else if (review.merge) {
        const k = (e) => `${e.id}\u0000${e.type || "llm"}`;
        const probed = new Set(review.merge.probedKeys || []);
        const stored = getReviewEntriesTx(db, review.alias);
        nextEntries = review.merge.mode === "daily" ? [...stored] : stored.filter((e) => !probed.has(k(e)));
        for (const up of review.merge.upserts || []) {
          const idx = nextEntries.findIndex((e) => k(e) === k(up));
          if (idx >= 0) nextEntries[idx] = up;
          else nextEntries.push(up);
        }
      } else {
        nextEntries = review.entries;
      }
      reviewCount = setReviewEntriesTx(db, review.alias, nextEntries).length;
    }
  });

  if (leaseLost) {
    return {
      removed: [], disabled: [], combosChanged: [], combosSkipped: [],
      aliasesRemoved: [], revalidationDropped: [], status: "lease_lost",
    };
  }
  if (reviewStale) {
    return {
      removed: [], disabled: [], combosChanged: [], combosSkipped: [],
      aliasesRemoved: [], revalidationDropped: [], status: "review_stale",
    };
  }
  if (reviewChanged || reviewConflict) {
    return {
      removed: [], disabled: [], combosChanged: [], combosSkipped: [],
      aliasesRemoved: [], revalidationDropped: [],
      status: reviewChanged ? "review_changed" : "review_conflict",
    };
  }

  for (const combo of combosChanged) {
    try { resetComboRotation(combo.name); } catch { /* rotation reset is best-effort */ }
  }

  return {
    removed,
    disabled,
    combosChanged,
    combosSkipped,
    aliasesRemoved,
    revalidationDropped,
    reviewCount,
    status: "applied",
  };
}
