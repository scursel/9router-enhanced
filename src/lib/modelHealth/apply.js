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

    // Revalidate first: drop anything whose generation moved since the
    // sweep snapshot (re-imported, re-enabled, deleted, ... mid-sweep).
    const applied = [];
    for (const action of actions || []) {
      if (getModelGenerationTx(db, storageAlias, action.id) !== action.generation) {
        revalidationDropped.push(action.id);
      } else {
        applied.push(action);
      }
    }

    const aliasesMap = getModelAliasesTx(db);
    const aliasFor = (id) => {
      const full = `${storageAlias}/${id}`;
      const legacy = `${providerId}/${id}`;
      return Object.entries(aliasesMap).find(([, m]) => m === full || m === legacy)?.[0] || null;
    };
    const candidatesFor = (action) => modelCandidates({
      modelId: action.id,
      providerId,
      providerStorageAlias: storageAlias,
      providerDisplayAlias: displayAlias,
      alias: aliasFor(action.id),
      fullModel: `${storageAlias}/${action.id}`,
    });

    const disableIds = [];
    const tombstones = [];
    const aliasNamesToDelete = new Set();

    for (const action of applied) {
      if (action.action === "remove" && action.source === "custom") {
        deleteCustomModelTx(db, { providerAlias: storageAlias, id: action.id, type: action.type || "llm" });
        removed.push(action);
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
