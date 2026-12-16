// In-process probe context for model-health probes (see
// docs/superpowers/specs/2026-12-16-model-health-sweep-design.md).
//
// Probe mode exists ONLY via runInProbeContext, called in-process by the
// model-health service. There is deliberately no HTTP activation (no header,
// cookie or query parameter can enter probe mode): side-effecting sites
// (usage writes, request logs, reactive catalog sync, executor retries and
// caches) check isProbeContext() and stand down, and parseUpstreamError
// records the raw upstream error here — in memory only — so the classifier
// can veto on the ENTIRE raw body (every nested field, numeric codes,
// metadata.raw, details[], ...) plus every parsed field and status.
//
// The raw body and all captured text stay in memory only: never persisted,
// logged, returned to clients or rendered. Only a reasonCode and a numeric
// status may leave the probe.

import { AsyncLocalStorage } from "node:async_hooks";

const probeStorage = new AsyncLocalStorage();

export function isProbeContext() {
  return probeStorage.getStore() !== undefined;
}

/** Current probe store (or null outside a context). For tests/diagnostics. */
export function getProbeStore() {
  return probeStorage.getStore() ?? null;
}

/**
 * Run `fn` inside a fresh probe context.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<{ value: T, upstreamError: { status: number|null, parsedStatus: number|null, rawStatus: number|null, statuses: number[], code: string|null, type: string|null, statusField: string|null, reasons: string[], message: string, rawBody: string|null, local?: true } | null }>}
 */
export async function runInProbeContext(fn) {
  const store = { upstreamError: null };
  try {
    const value = await probeStorage.run(store, fn);
    return { value, upstreamError: store.upstreamError };
  } finally {
    // Clear on exit: async resources created inside the probe (timers,
    // detached promises) inherit this store object and would otherwise
    // keep the raw upstream body alive past the probe that captured it.
    store.upstreamError = null;
  }
}

/**
 * Record the raw upstream error for classification. No-op outside a probe
 * context. Records MERGE and never lose evidence:
 * - `status` (last explicit) keeps its historical meaning for callers;
 * - `rawStatus` is the FIRST status recorded (the raw HTTP status from
 *   parseUpstreamError's initial capture) and is never overwritten by an
 *   executor-synthesized status, which arrives as `parsedStatus`;
 * - `statuses` collects every distinct status seen (raw + parsed), so the
 *   classifier can veto on either;
 * - `rawBody` and `message` ACCUMULATE: distinct captures concatenate
 *   (bounded), so an executor-synthesized rewrite recorded later never
 *   erases the original upstream evidence;
 * - reasons accumulate (union), code/type/statusField take the latest
 *   non-empty value.
 */
export function recordProbeUpstreamError({ status, parsedStatus, code, type, statusField, reasons, message, rawBody, local } = {}) {
  const store = probeStorage.getStore();
  if (!store) return;
  const prev = store.upstreamError || {
    status: null, parsedStatus: null, rawStatus: null, statuses: [],
    code: null, type: null, statusField: null, reasons: [], message: "", rawBody: null,
  };
  const str = (v) => (typeof v === "string" && v !== "" ? v : null);
  const num = (v) => (Number.isFinite(v) ? v : null);
  const nextReasons = Array.isArray(reasons)
    ? reasons.filter((r) => typeof r === "string" && r !== "")
    : [];
  const statuses = [...prev.statuses];
  for (const s of [num(status), num(parsedStatus)]) {
    if (s !== null && !statuses.includes(s)) statuses.push(s);
  }
  // Messages and raw bodies ACCUMULATE across records: an executor
  // rewrite (synthesized status/body) recorded after the original must
  // never erase the original evidence the veto scans. Distinct values
  // are concatenated (bounded); identical repeats stay single.
  const nextMessage = typeof message === "string" && message !== "" ? message : null;
  const prevMessage = prev.message || "";
  const mergedMessage = !nextMessage ? prevMessage
    : !prevMessage ? nextMessage
    : (prevMessage === nextMessage || prevMessage.trim() === nextMessage)
      ? prevMessage
      : `${prevMessage.trim()} ${nextMessage}`.slice(0, 8192);
  const nextRawBody = typeof rawBody === "string" && rawBody !== "" ? rawBody : null;
  const mergedRawBody = nextRawBody && prev.rawBody && nextRawBody !== prev.rawBody
    ? `${prev.rawBody}\n${nextRawBody}`.slice(0, 131072)
    : (nextRawBody || prev.rawBody);
  const entry = {
    status: num(status) ?? prev.status,
    parsedStatus: num(parsedStatus) ?? prev.parsedStatus,
    rawStatus: prev.rawStatus ?? num(status) ?? prev.status,
    statuses,
    code: str(code) ?? prev.code,
    type: str(type) ?? prev.type,
    statusField: str(statusField) ?? prev.statusField,
    reasons: [...new Set([...prev.reasons, ...nextReasons])],
    message: mergedMessage,
    rawBody: mergedRawBody,
  };
  if (local === true || prev.local === true) entry.local = true;
  store.upstreamError = entry;
}
