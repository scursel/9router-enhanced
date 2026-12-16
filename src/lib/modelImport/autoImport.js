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
} from "@/lib/db/index.js";
import { LEASE_TTL_MS, SUSPICIOUS_RATIO, SUSPICIOUS_MIN_TESTED } from "@/lib/modelHealth/constants.js";

// Pure: does cfg (settings.autoModelImport) call for a run right now?
// `now`'s LOCAL calendar day is what "already ran today" is measured against,
// matching the hour also being read in local time.
const DEFAULT_AUTO_IMPORT_HOUR = 4;

export function isAutoImportDue(cfg, now = new Date()) {
  if (!cfg || cfg.enabled !== true) return false;
  const hour = Number.isInteger(cfg.hour) && cfg.hour >= 0 && cfg.hour <= 23
    ? cfg.hour
    : DEFAULT_AUTO_IMPORT_HOUR;
  if (now.getHours() < hour) return false;
  if (!cfg.lastRunAt) return true;

  const last = new Date(cfg.lastRunAt);
  if (Number.isNaN(last.getTime())) return true;

  const sameLocalDay =
    last.getFullYear() === now.getFullYear() &&
    last.getMonth() === now.getMonth() &&
    last.getDate() === now.getDate();

  return !sameLocalDay;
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
    const filtered = applyImportFilters(listing.candidates || [], rule?.filters || {});

    let leaseLost = false;
    let result;
    try {
      result = await doImport({
        providerId,
        storageAlias,
        models: filtered,
        testFirst: rule?.testFirst === true,
        concurrency: 1,
        deps: {
          probe: deps.probeModelAllAccounts,
          onEachModel: async () => {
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
    const verdictFailures = (result.failed || []).filter((f) => f.verdict === "remove" || f.verdict === "disable");
    const testedCount = filtered.length;
    const suspicious = testedCount >= SUSPICIOUS_MIN_TESTED
      && verdictFailures.length / Math.max(testedCount, 1) > SUSPICIOUS_RATIO;

    if (!suspicious && (verdictFailures.length > 0 || (result.failed || []).some((f) => f.verdict !== "remove" && f.verdict !== "disable") || (result.imported || []).length > 0)) {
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
        for (const f of result.failed || []) {
          if (f.verdict === "remove" || f.verdict === "disable") {
            const existing = suspects[f.id];
            const confirmed = existing
              && existing.verdict === f.verdict
              && isEarlierLocalDay(existing.firstSeenAt, nowMs);
            if (confirmed) {
              tombstones.push({
                id: f.id,
                type: kindById.get(f.id) || "llm",
                reason: f.verdict === "remove" ? "discontinued" : "not_in_plan",
              });
              delete suspects[f.id];
            } else {
              suspects[f.id] = {
                verdict: f.verdict,
                reasonCode: f.reasonCode,
                firstSeenAt: existing?.verdict === f.verdict && existing.firstSeenAt
                  ? existing.firstSeenAt
                  : new Date(nowMs).toISOString(),
                source: "import",
              };
            }
          } else {
            delete suspects[f.id];
          }
        }
        for (const id of result.imported || []) delete suspects[id];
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
    const settings = await loadSettings();
    const cfg = settings?.autoModelImport || {};

    const rules = await listRules();
    const providers = [];
    for (const [providerId, rule] of Object.entries(rules || {})) {
      if (rule?.enabled !== true) continue;
      providers.push(await runForProvider(providerId, rule, deps));
    }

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
