// Daily model-health routine: sweep every provider with an enabled health
// rule, sequentially, under a per-provider health-daily lease. Extracted
// from POST /api/models/health/auto so the scheduler tick and the manual
// "run now" share one implementation. Persists codes/counts/ids only —
// never raw upstream text. Fail-open per provider: one provider's failure
// is recorded (status "error", abortReason "sweep_failed") and never stops
// the remaining providers or the caller.
import { randomUUID } from "node:crypto";
import {
  listHealthRules, getHealthSettings, saveHealthSettings,
} from "./rules.js";
import { runModelHealthSweep } from "./sweep.js";
import { acquireProviderLease, releaseProviderLease } from "@/lib/db/index.js";
import { LEASE_TTL_MS } from "./constants.js";

// Module single-flight: a slow run (scheduler tick or manual run-now)
// must not overlap another daily run.
let running = false;

/**
 * @param {object} [deps] injectable collaborators (tests)
 * @returns {Promise<{ busy: true } | { at: string, providers: Array }>}
 */
export async function runAllHealthSweeps(deps = {}, opts = {}) {
  if (running) return { busy: true };
  running = true;
  // Request abort (manual "run now"): honoured between providers and
  // passed into every sweep. The scheduler path passes no signal and is
  // unaffected.
  const signal = opts?.signal ?? deps?.signal ?? null;

  const loadSettings = deps.getHealthSettings || getHealthSettings;
  const saveSettings = deps.saveHealthSettings || saveHealthSettings;
  const listRules = deps.listHealthRules || listHealthRules;
  const acquireLease = deps.acquireProviderLease || acquireProviderLease;
  const releaseLease = deps.releaseProviderLease || releaseProviderLease;
  const sweep = deps.runModelHealthSweep || runModelHealthSweep;
  const now = deps.now || (() => new Date());

  try {
    const at = now().toISOString();
    const settings = await loadSettings();
    const rules = await listRules();
    const providers = [];
    for (const [providerId, rule] of Object.entries(rules || {})) {
      if (rule?.enabled !== true) continue;
      if (signal?.aborted) break;
      const owner = `health-daily:${randomUUID()}`;
      let acquired = false;
      try {
        acquired = await acquireLease(providerId, owner, LEASE_TTL_MS);
      } catch {
        acquired = false;
      }
      if (!acquired) {
        providers.push({ providerId, status: "busy", removed: 0, disabled: 0, suspects: [], inconclusive: 0 });
        continue;
      }
      try {
        const result = await sweep({ providerId, mode: "daily", leaseOwner: owner, signal });
        providers.push({
          providerId,
          status: result?.status || "error",
          ...(result?.abortReason ? { abortReason: result.abortReason } : {}),
          removed: result?.removed?.length || 0,
          disabled: result?.disabled?.length || 0,
          suspects: (result?.suspects || []).map((s) => s.id),
          review: result?.review?.length || 0,
          reviewPending: result?.reviewPending ?? 0,
          inconclusive: result?.inconclusive?.length || 0,
        });
      } catch {
        providers.push({ providerId, status: "error", abortReason: "sweep_failed", removed: 0, disabled: 0, suspects: [], review: 0, reviewPending: 0, inconclusive: 0 });
      } finally {
        try { await releaseLease(providerId, owner); } catch { /* best-effort */ }
      }
    }
    // A run where every provider ended aborted/no_accounts/busy/error
    // didn't really "run" — leave lastRunAt alone so the next tick retries.
    // Still persist lastResult so the profile card can show the outcome.
    const nothingApplied = (providers.length > 0 && providers.every((p) =>
      p.status === "aborted" || p.status === "no_accounts" || p.status === "busy" || p.status === "error" || p.status === "cancelled"))
      || (signal?.aborted === true);
    await saveSettings({
      lastRunAt: nothingApplied ? settings.lastRunAt ?? null : at,
      lastResult: { at, providers },
    });
    return { at, providers };
  } finally {
    running = false;
  }
}
