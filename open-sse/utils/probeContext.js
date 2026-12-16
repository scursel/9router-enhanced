// In-process probe context for model-health probes (see
// docs/superpowers/specs/2026-12-16-model-health-sweep-design.md).
//
// Probe mode exists ONLY via runInProbeContext, called in-process by the
// model-health service. There is deliberately no HTTP activation (no header,
// cookie or query parameter can enter probe mode): side-effecting sites
// (usage writes, request logs, reactive catalog sync, executor retries and
// caches) check isProbeContext() and stand down, and parseUpstreamError
// records the raw upstream {status, code, type, statusField, reasons,
// message} here — in memory only — so the (deny-by-default) classifier can
// veto on EVERY structured field without raw text ever being persisted,
// logged or returned.

import { AsyncLocalStorage } from "node:async_hooks";

const probeStorage = new AsyncLocalStorage();

export function isProbeContext() {
  return probeStorage.getStore() !== undefined;
}

/**
 * Run `fn` inside a fresh probe context.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<{ value: T, upstreamError: { status: number|null, code: string|null, type: string|null, statusField: string|null, reasons: string[], message: string, local?: true } | null }>}
 */
export async function runInProbeContext(fn) {
  const store = { upstreamError: null };
  const value = await probeStorage.run(store, fn);
  return { value, upstreamError: store.upstreamError };
}

/**
 * Record the raw upstream error for classification. No-op outside a probe
 * context. Strings only. Records MERGE (non-empty new fields win, omitted
 * fields keep the previous value) so a later executor-synthesized record
 * can never erase structured fields captured from the raw body — a lost
 * veto field would be a false-delete risk.
 */
export function recordProbeUpstreamError({ status, code, type, statusField, reasons, message, local } = {}) {
  const store = probeStorage.getStore();
  if (!store) return;
  const prev = store.upstreamError || { status: null, code: null, type: null, statusField: null, reasons: [], message: "" };
  const str = (v) => (typeof v === "string" && v !== "" ? v : null);
  const nextReasons = Array.isArray(reasons)
    ? reasons.filter((r) => typeof r === "string" && r !== "")
    : [];
  const entry = {
    status: Number.isFinite(status) ? status : prev.status,
    code: str(code) ?? prev.code,
    type: str(type) ?? prev.type,
    statusField: str(statusField) ?? prev.statusField,
    reasons: nextReasons.length > 0 ? nextReasons : prev.reasons,
    message: typeof message === "string" && message !== "" ? message : prev.message,
  };
  if (local === true || prev.local === true) entry.local = true;
  store.upstreamError = entry;
}
