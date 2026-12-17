// Daily auto-import: for each enabled import rule, list candidates, filter
// them, and import the new ones (probing first when the rule asks). Models
// whose probe verdict is remove/disable become suspects (source "import");
// the same verdict on a later local day confirms to a tombstone. All
// failures surface as allowlisted errorCodes — never raw error text.
import { randomUUID } from "node:crypto";
import { listImportRules } from "./rules.js";
import { listImportCandidates, resolveStorageAlias } from "./candidates.js";
import { applyImportFilters } from "@/shared/utils/importProviderModels.js";
import { runImport } from "./runImport.js";
import { hasUsableAccount } from "@/sse/services/auth.js";
import {
  getSettings, updateSettings, getAdapter,
  acquireProviderLease, renewProviderLease, releaseProviderLease,
  getSuspectsTx, setSuspectsTx, addRemovedModelsTx, isLeaseHeldTx,
  getDisabledByProvider, getModelGenerationTx, getAllModelGenerationsTx,
  getDisabledTx, getRemovedModelsTx, hasAnyCustomModelTx,
} from "@/lib/db/index.js";
import {
  isOpenAICompatibleProvider, isAnthropicCompatibleProvider,
} from "@/shared/constants/providers";
import { LEASE_TTL_MS, SUSPICIOUS_RATIO, SUSPICIOUS_MIN_TESTED } from "@/lib/modelHealth/constants.js";
import { isDailyRunDue } from "./dailyDue.js";

// Pure: does cfg (settings.autoModelImport) call for a run right now?
// Delegates to the shared daily due-check (hour lives on cfg here).
export function isAutoImportDue(cfg, now = new Date()) {
  return isDailyRunDue(cfg, cfg?.hour, now);
}

function isEarlierLocalDay(iso, nowMs) {
  const a = new Date(iso);
  const b = new Date(nowMs);
  const dayA = new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime();
  const dayB = new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime();
  return dayA < dayB;
}

/**
 * Import new models for one provider under the import-auto lease.
 * @returns {Promise<{ providerId: string, imported?: string[], failed?: Array, skipped?: string, errorCode?: string }>}
 */
export async function runAutoImportForProvider(providerId, rule, deps = {}) {
  const hasUsable = deps.hasUsableAccount || hasUsableAccount;
  const acquireLease = deps.acquireProviderLease || acquireProviderLease;
  const renewLease = deps.renewProviderLease || renewProviderLease;
  const releaseLease = deps.releaseProviderLease || releaseProviderLease;
  const listCandidates = deps.listImportCandidates || listImportCandidates;
  const doImport = deps.runImport || runImport;
  const now = deps.now || (() => Date.now());

  if (!(await hasUsable(providerId))) {
    return { providerId, skipped: "no_accounts" };
  }

  const owner = `import-auto:${randomUUID()}`;
  let acquired = false;
  try {
    acquired = await acquireLease(providerId, owner, LEASE_TTL_MS);
  } catch {
    return { providerId, errorCode: "import_failed" };
  }
  if (!acquired) return { providerId, skipped: "busy" };

  try {
    let listing;
    try {
      listing = await listCandidates(providerId, { fetchImpl: deps.fetchImpl });
    } catch {
      console.log(`[modelImport] auto-import candidates failed for ${providerId} (candidates_failed)`);
      return { providerId, errorCode: "candidates_failed" };
    }
    const storageAlias = listing.storageAlias || resolveStorageAlias(providerId);
    // Automatic runs always force onlyNew (main behaviour): a saved
    // onlyNew:false must never resurrect already-imported or tombstoned
    // models. Disabled ids are excluded independently for the same reason.
    let filtered = applyImportFilters(listing.candidates || [], { ...(rule?.filters || {}), onlyNew: true });
    let disabledIds;
    try {
      const loadDisabled = deps.getDisabledByProvider || getDisabledByProvider;
      disabledIds = new Set(await loadDisabled(storageAlias));
    } catch {
      console.log(`[modelImport] auto-import disabled lookup failed for ${providerId} (import_failed)`);
      return { providerId, errorCode: "import_failed" };
    }
    filtered = filtered.filter((c) => !disabledIds.has(c.id));
    // Compatible-node providers always store imported models as "llm"
    // (CompatibleModelsSection only displays llm rows). The probe itself
    // still runs with the model's own kind; only the stored type is forced.
    const forceKind = (isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId))
      ? "llm" : undefined;

    // Generation snapshot BEFORE the (slow) probes: the write transaction
    // revalidates against it, so a model edited/imported/disabled during
    // probing invalidates its suspect chain instead of confirming.
    let snapshotGenerations = {};
    let snapshotOk = false;
    try {
      const loadGens = deps.getAllModelGenerationsTx || getAllModelGenerationsTx;
      snapshotGenerations = loadGens(await getAdapter(), storageAlias) || {};
      snapshotOk = true;
    } catch { /* best-effort: fall back to reading generations in the write tx */ }

    let leaseLost = false;
    let result;
    try {
      result = await doImport({
        providerId,
        storageAlias,
        models: filtered,
        testFirst: rule?.testFirst === true,
        ...(forceKind ? { forceKind } : {}),
        leaseOwner: owner,
        onlyIfAbsent: true,
        concurrency: 1,
        deps: {
          probe: deps.probeModelAllAccounts,
          onEachModel: async () => {
            const ok = await renewLease(providerId, owner, LEASE_TTL_MS).catch(() => false);
            if (!ok) leaseLost = true;
            return ok;
          },
          beforeWrite: async () => {
            const ok = await renewLease(providerId, owner, LEASE_TTL_MS).catch(() => false);
            if (!ok) leaseLost = true;
            return ok;
          },
        },
      });
    } catch {
      console.log(`[modelImport] auto-import failed for ${providerId} (import_failed)`);
      return { providerId, errorCode: "import_failed" };
    }

    // Suspects + confirmations, written in one lease-checked transaction.
    // A flagged import probe ("review" — the probe never returns
    // remove/disable anymore; legacy values still count) only excludes a
    // NOT-YET-IMPORTED candidate from future auto-imports once confirmed
    // on a later day. It never touches a model the user already has, and
    // a manual import clears the exclusion.
    const isFlagged = (f) => f.verdict === "review" || f.verdict === "remove" || f.verdict === "disable";
    const verdictFailures = (result.failed || []).filter(isFlagged);
    // Ratio denominator = models actually probed. Untestable kinds (never
    // dispatched) and other unprobed rows must not dilute the guard.
    const testedCount = (result.imported || []).length
      + (result.failed || []).filter((f) => f.reasonCode !== "untestable_kind").length;
    const suspicious = testedCount >= SUSPICIOUS_MIN_TESTED
      && verdictFailures.length / Math.max(testedCount, 1) > SUSPICIOUS_RATIO;

    // The transaction runs whenever there is evidence — including on
    // suspicious runs, which must still clear stale suspects for models
    // with intervening success (imported / non-verdict failures) while
    // writing no NEW suspects or tombstones.
    if ((result.failed || []).length > 0 || (result.imported || []).length > 0) {
      const nowMs = now();
      const kindById = new Map(filtered.map((m) => [m.id, m.kind || "llm"]));
      const adapter = await getAdapter();
      adapter.transaction(() => {
        if (!isLeaseHeldTx(adapter, providerId, owner)) {
          leaseLost = true;
          return;
        }
        const suspects = { ...getSuspectsTx(adapter, storageAlias) };
        const tombstones = [];
        const disabledNow = new Set(getDisabledTx(adapter, storageAlias));
        // Suspects are keyed by (id, type) — same scheme as the sweep.
        const sKey = (id, type) => `${id}\u0000${type || "llm"}`;
        const deleteSuspect = (id, type) => {
          delete suspects[sKey(id, type)];
          // Legacy bare-id entries never confirm and never linger for
          // ids tested under the (id, type) scheme (audit round 4).
          delete suspects[id];
        };
        const removedNow = new Set(
          (getRemovedModelsTx(adapter, storageAlias) || [])
            .filter((e) => e?.id)
            .map((e) => sKey(e.id, e.type)),
        );
        for (const f of result.failed || []) {
          const fType = kindById.get(f.id) || f.type || f.kind || "llm";
          const fKey = sKey(f.id, fType);
          if (isFlagged(f)) {
            if (suspicious) continue;
            // Composite (id, type) only: a legacy bare-id chain must
            // never confirm another type's failure (audit round 4).
            const existing = suspects[fKey];
            // Confirmation binds to the same source and the generation
            // snapshotted BEFORE probing. A generation move (or the model
            // becoming present/disabled/tombstoned) during probing means
            // the evidence chain is stale: clear it, confirm nothing.
            const liveGeneration = getModelGenerationTx(adapter, storageAlias, f.id);
            const generation = snapshotOk ? (snapshotGenerations[f.id] ?? 0) : liveGeneration;
            const presentNow = hasAnyCustomModelTx(adapter, storageAlias, f.id)
              || disabledNow.has(f.id) || removedNow.has(fKey);
            if (liveGeneration !== generation || presentNow) {
              deleteSuspect(f.id, fType);
              continue;
            }
            const confirmed = existing
              && existing.verdict === f.verdict
              && existing.source === "import"
              && existing.generation === generation
              && isEarlierLocalDay(existing.firstSeenAt, nowMs);
            if (confirmed) {
              tombstones.push({
                id: f.id,
                type: fType,
                reason: (f.verdict === "disable" || f.reasonCode === "possibly_not_in_plan") ? "not_in_plan" : "discontinued",
              });
              deleteSuspect(f.id, fType);
            } else {
              const sameChain = existing?.verdict === f.verdict && existing?.source === "import"
                && existing?.generation === generation && existing.firstSeenAt;
              if (suspects[f.id] !== undefined && suspects[fKey] === undefined) delete suspects[f.id];
              suspects[fKey] = {
                verdict: f.verdict,
                reasonCode: f.reasonCode,
                firstSeenAt: sameChain ? existing.firstSeenAt : new Date(nowMs).toISOString(),
                source: "import",
                generation,
              };
            }
          } else {
            deleteSuspect(f.id, fType);
          }
        }
        for (const id of result.imported || []) {
          for (const k of Object.keys(suspects)) {
            if (k === id || k.startsWith(`${id}\u0000`)) delete suspects[k];
          }
        }
        if (tombstones.length > 0) addRemovedModelsTx(adapter, storageAlias, tombstones);
        setSuspectsTx(adapter, storageAlias, suspects);
      });
    }

    if (leaseLost) return { providerId, errorCode: "lease_lost" };
    return {
      providerId,
      imported: result.imported,
      failed: result.failed,
      ...(suspicious ? { suspicious: true } : {}),
    };
  } finally {
    try { await releaseLease(providerId, owner); } catch { /* best-effort */ }
  }
}

// Module-level single-flight lock: a slow sweep (or one triggered manually
// while the timer's own tick is mid-run) must not overlap another.
let running = false;

/**
 * Run every enabled import rule sequentially, then persist the outcome into
 * settings.autoModelImport. Never throws: a sweep-level failure is returned
 * as `{ busy: false, errorCode: "import_failed" }` (code only).
 * @param {object} [deps]
 */
export async function runAllAutoImports(deps = {}) {
  if (running) return { busy: true };
  running = true;

  try {
    const loadSettings = deps.getSettings || getSettings;
    const saveSettings = deps.updateSettings || updateSettings;
    const listRules = deps.listImportRules || listImportRules;
    const runForProvider = deps.runAutoImportForProvider || runAutoImportForProvider;

    const at = new Date().toISOString();

    const rules = await listRules();
    const providers = [];
    for (const [providerId, rule] of Object.entries(rules || {})) {
      // A saved rule means enrolled (main behaviour): saveImportRule never
      // writes `enabled`. Skip only an explicit opt-out.
      if (rule?.enabled === false) continue;
      providers.push(await runForProvider(providerId, rule, deps));
    }

    // Re-read settings at save time: a long sweep must not resurrect a
    // toggle the user switched off while it ran.
    const settings = await loadSettings();
    const cfg = settings?.autoModelImport || {};

    // A sweep where every provider errored didn't really "run" — leave
    // lastRunAt alone so the next tick retries today. Still persist
    // lastResult so the settings card can show the outcome.
    const allProvidersErrored = providers.length > 0 && providers.every((p) => p?.errorCode);
    await saveSettings({
      autoModelImport: {
        ...cfg,
        lastRunAt: allProvidersErrored ? cfg.lastRunAt ?? null : at,
        lastResult: { at, providers },
      },
    });

    return { busy: false, at, providers };
  } catch {
    console.log("[modelImport] auto-import failed (import_failed)");
    return { busy: false, errorCode: "import_failed" };
  } finally {
    running = false;
  }
}
