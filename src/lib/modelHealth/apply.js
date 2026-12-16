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
 *   suspects?: { alias: string, map: object } }} input
 */
export async function applySweepActions({ providerId, storageAlias, leaseOwner, actions = [], suspects } = {}) {
  const db = await getAdapter();
  const displayAlias = getProviderAlias(providerId);

  let leaseLost = false;
  let removed = [];
  let disabled = [];
  let combosChanged = [];
  let combosSkipped = [];
  let aliasesRemoved = [];
  let revalidationDropped = [];

  db.transaction(() => {
    if (!isLeaseHeldTx(db, providerId, leaseOwner)) {
      leaseLost = true;
      return;
    }

    // Revalidate first, inside the write transaction: drop anything whose
    // generation moved since the sweep snapshot (re-imported, re-enabled,
    // deleted, ... mid-sweep), anything disabled/tombstoned meanwhile,
    // and custom records that no longer exist.
    const disabledNow = new Set(getDisabledTx(db, storageAlias));
    const removedNow = new Set(
      (getRemovedModelsTx(db, storageAlias) || []).map((e) => e?.id).filter(Boolean),
    );
    const applied = [];
    for (const action of actions || []) {
      const stale = getModelGenerationTx(db, storageAlias, action.id) !== action.generation
        || disabledNow.has(action.id)
        || removedNow.has(action.id)
        || (action.source === "custom"
          && !getCustomModelTx(db, storageAlias, action.id, action.type || "llm"));
      if (stale) {
        revalidationDropped.push(action.id);
      } else {
        applied.push(action);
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
      if (action.action === "remove" && action.source === "custom") {
        deleteCustomModelTx(db, { providerAlias: storageAlias, id: action.id, type: action.type || "llm" });
        removed.push(action);
        // A same-id builtin/live catalog copy shadowed by the custom
        // record would become visible again once the record is gone —
        // disable the id so the catalog copy stays suppressed. A second
        // CUSTOM type with the same id keeps its own identity: never
        // suppress it for another type's removal.
        const shadowsCatalog = (action.shadowedSources || []).some(
          (s) => s === "builtin" || s === "live",
        );
        const otherTypeRemains = hasCustomModelOfOtherTypeTx(
          db, storageAlias, action.id, action.type || "llm",
        );
        if (shadowsCatalog && !otherTypeRemains) {
          disableIds.push(action.id);
        }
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
      if (action.action === "remove") {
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

    if (applied.length > 0) {
      const allCandidates = [...new Set(applied.flatMap((a) => candidatesFor(a)))];
      const result = removeModelFromCombosTx(db, allCandidates, { skipIfEmptied: true });
      combosChanged = result.combos;
      combosSkipped = result.skipped;
    }

    // Suspects ride the same transaction (daily mode), written last so a
    // failure anywhere above still rolls the whole apply back.
    if (suspects) {
      setSuspectsTx(db, suspects.alias, suspects.map);
    }
  });

  if (leaseLost) {
    return {
      removed: [], disabled: [], combosChanged: [], combosSkipped: [],
      aliasesRemoved: [], revalidationDropped: [], status: "lease_lost",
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
    status: "applied",
  };
}
