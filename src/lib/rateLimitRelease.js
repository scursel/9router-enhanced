// Release a 429 model lock when a fresh usage read proves quota is available
// again (limit reset / quota bought outside 9router). Ported from upstream
// d70dace4 (src/sse/services/auth.js `releaseRateLimitFromUsage` +
// src/sse/services/claudeQuotaRecovery.js `isClaudeUsageAvailable`); kept in
// src/lib so the usage API route can use it without depending on src/sse.
// Other errors (401/403/5xx) and soft usage failures never release the lock.
//
// Integration note (2026-12-12 candidate merge): this is the canonical
// implementation. src/sse/services/auth.js re-exports
// `releaseRateLimitFromUsage` from here (the path the usage route imports),
// and src/sse/services/claudeQuotaRecovery.js imports both helpers from here
// and re-exports `isClaudeUsageAvailable` — one implementation of the
// capacity rules instead of copies in auth.js and the Claude probe.
import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { MODEL_LOCK_PREFIX, MODEL_LOCK_ALL } from "open-sse/services/accountFallback.js";

const RATE_LIMIT_STATUS = 429;

function getWindowRemainingPercent(window) {
  if (!window || typeof window !== "object" || window.unlimited) return null;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage;
  const total = Number(window.total);
  const used = Number(window.used);
  if (total > 0 && Number.isFinite(used)) return ((total - used) / total) * 100;
  return null;
}

/** True only when the usage read measured at least one window and none is exhausted. */
function hasQuotaCapacity(quotas) {
  const measured = Object.values(quotas || {}).map(getWindowRemainingPercent).filter((v) => v !== null);
  return measured.length > 0 && measured.every((v) => v > 0);
}

function isWindowExhausted(window) {
  if (!window || typeof window !== "object") return false;
  if (typeof window.used === "number") return window.used >= 100;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage <= 0;
  return false;
}

/**
 * True only when a live Claude OAuth usage payload explicitly shows capacity
 * available for the requested model (all applicable windows < 100%).
 * Any error payload or missing quota data returns false so the lock stays.
 * @param {object|null|undefined} usage
 * @param {string|null} model
 */
export function isClaudeUsageAvailable(usage, model = null) {
  if (usage?.plan !== "Claude Code") return false;
  const quotas = usage?.quotas;
  if (!quotas || typeof quotas !== "object") return false;

  const entries = Object.entries(quotas).filter(([, w]) =>
    w && typeof w === "object" && (typeof w.used === "number" || typeof w.remainingPercentage === "number")
  );
  if (entries.length === 0) return false;

  if (isWindowExhausted(quotas["session (5h)"])) return false;
  if (isWindowExhausted(quotas["weekly (7d)"])) return false;

  const lowerModel = model ? String(model).toLowerCase() : null;
  for (const [key, window] of entries) {
    const match = key.match(/^weekly (.+) \(7d\)$/);
    if (!match) continue;
    const family = match[1].trim().toLowerCase();
    // When a model is specified, only block on a matching model-scoped weekly
    // window; for an account-level lock (model === null), require every window.
    if (!lowerModel || lowerModel.includes(family)) {
      if (isWindowExhausted(window)) return false;
    }
  }

  return true;
}

/** Whether a usage read proves the upstream limit behind this lock key is free again. */
function isLockReleasedByUsage(provider, usage, lockKey) {
  if (provider === "codex") return usage.limitReached === false;
  if (provider === "claude") {
    const model = lockKey === MODEL_LOCK_ALL ? null : lockKey.slice(MODEL_LOCK_PREFIX.length);
    return isClaudeUsageAvailable(usage, model);
  }
  return hasQuotaCapacity(usage.quotas);
}

/**
 * Unlock a 429-limited account when a usage read shows its quota is available
 * again (reset or quota bought outside 9router). Other errors (401/403/5xx)
 * are left alone.
 * @param {string} connectionId
 * @param {object} usage - result of getUsageForProvider
 * @param {number} readStartedAt - ms timestamp taken before the usage read
 * @returns {Promise<boolean>} true when the account was unlocked
 */
export async function releaseRateLimitFromUsage(connectionId, usage, readStartedAt) {
  if (!usage?.quotas || usage.message) return false;
  // Re-read: a fresh 429 may have landed while usage was in flight.
  const conn = await getProviderConnectionById(connectionId);
  if (!conn || Number(conn.errorCode) !== RATE_LIMIT_STATUS) return false;
  if (new Date(conn.lastErrorAt).getTime() > readStartedAt) return false;

  const now = Date.now();
  const lockKeys = Object.keys(conn).filter((k) => k.startsWith(MODEL_LOCK_PREFIX) && conn[k]);
  const activeLocks = lockKeys.filter((k) => new Date(conn[k]).getTime() > now);
  let released;
  if (activeLocks.length) {
    released = activeLocks.filter((k) => isLockReleasedByUsage(conn.provider, usage, k));
    if (released.length === 0) return false;
  } else {
    // Locks already expired but the 429 status stayed: clear it only when usage proves capacity.
    if (!isLockReleasedByUsage(conn.provider, usage, MODEL_LOCK_ALL)) return false;
    released = [];
  }

  // Clear the released locks plus any expired ones.
  const update = Object.fromEntries(lockKeys
    .filter((k) => released.includes(k) || !activeLocks.includes(k))
    .map((k) => [k, null]));
  if (released.length === activeLocks.length) {
    Object.assign(update, { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 });
  }
  await updateProviderConnection(conn.id, update);
  console.info(`[AUTH] ${conn.provider} | usage shows quota available, released ${released.length || "stale"} 429 lock(s) for ${String(conn.id || "").slice(0, 8)}`);
  return true;
}
