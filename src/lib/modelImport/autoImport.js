// Daily model-health sweep core (replaces the old import-only auto-import):
// for each enabled per-provider health rule, runs the Task 9 sweep in daily
// mode under the persisted provider lease — candidates become suspects and
// only confirmations from an earlier local day are applied. The global
// switch is settings.autoModelHealth.enabled (src/lib/modelHealth/rules.js).
import { randomUUID } from "node:crypto";
import { listHealthRules, getHealthSettings, saveHealthSettings } from "@/lib/modelHealth/rules.js";
import { runModelHealthSweep } from "@/lib/modelHealth/sweep.js";
import { acquireProviderLease, releaseProviderLease } from "@/lib/db/index.js";
import { LEASE_TTL_MS } from "@/lib/modelHealth/constants.js";

// Pure: does cfg (settings.autoModelHealth) call for a run right now?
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

/**
 * Sweep one provider in daily mode under its persisted lease. Never throws —
 * failures are captured as a status code (never raw error text).
 * @param {string} providerId
 * @param {{ enabled?: boolean }} rule
 * @param {object} [deps]
 */
export async function runAutoImportForProvider(providerId, rule, deps = {}) {
  const sweep = deps.runModelHealthSweep || runModelHealthSweep;
  const acquireLease = deps.acquireProviderLease || acquireProviderLease;
  const releaseLease = deps.releaseProviderLease || releaseProviderLease;

  const owner = `health-daily:${randomUUID()}`;
  let acquired = false;
  try {
    acquired = await acquireLease(providerId, owner, LEASE_TTL_MS);
  } catch {
    return { providerId, status: "error" };
  }
  if (!acquired) return { providerId, status: "busy" };

  try {
    const result = await sweep({ providerId, mode: "daily", leaseOwner: owner });
    return {
      providerId,
      status: result?.status || "error",
      removed: result?.removed?.length || 0,
      disabled: result?.disabled?.length || 0,
      suspects: result?.suspects?.length || 0,
    };
  } catch {
    console.log(`[modelHealth] daily sweep failed for ${providerId} (error)`);
    return { providerId, status: "error" };
  } finally {
    try { await releaseLease(providerId, owner); } catch { /* best-effort */ }
  }
}

// Module-level single-flight lock: a slow sweep (or one triggered manually
// while the timer's own tick is mid-run) must not overlap another.
let running = false;

/**
 * Run every enabled health rule sequentially, then persist the outcome into
 * the health settings. Never throws: a sweep-level failure is returned as
 * `{ busy: false, error: "sweep_failed" }` (code only, no raw text).
 * @param {object} [deps]
 */
export async function runAllAutoImports(deps = {}) {
  if (running) return { busy: true };
  running = true;

  try {
    const listRules = deps.listHealthRules || listHealthRules;
    const loadSettings = deps.getHealthSettings || getHealthSettings;
    const saveSettings = deps.saveHealthSettings || saveHealthSettings;
    const runForProvider = deps.runAutoImportForProvider || runAutoImportForProvider;

    const at = new Date().toISOString();
    const settings = await loadSettings();
    if (settings?.enabled !== true) {
      return { busy: false, at, providers: [] };
    }

    const rules = await listRules();
    const providers = [];
    for (const [providerId, rule] of Object.entries(rules || {})) {
      if (rule?.enabled !== true) continue;
      providers.push(await runForProvider(providerId, rule, deps));
    }

    // A sweep where every provider errored didn't really "run" — leave
    // lastRunAt alone so the next tick retries today. Still persist
    // lastResult so the settings card can show the outcome.
    const allProvidersErrored = providers.length > 0 && providers.every((p) => p?.status === "error");
    await saveSettings({
      lastRunAt: allProvidersErrored ? settings.lastRunAt ?? null : at,
      lastResult: { at, providers },
    });

    return { busy: false, at, providers };
  } catch {
    console.log("[modelHealth] daily sweep failed (sweep_failed)");
    return { busy: false, error: "sweep_failed" };
  } finally {
    running = false;
  }
}
