// In-process probe context for model-health probes (see
// docs/superpowers/specs/2026-12-16-model-health-sweep-design.md).
//
// Probe mode exists ONLY via runInProbeContext, called in-process by the
// model-health service. There is deliberately no HTTP activation (no header,
// cookie or query parameter can enter probe mode): side-effecting sites
// (usage writes, request logs, reactive catalog sync, executor retries and
// caches) check isProbeContext() and stand down, and parseUpstreamError
// records the raw upstream {status, code, message} here — in memory only —
// so the classifier can act on it without raw text ever being persisted,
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
 * @returns {Promise<{ value: T, upstreamError: { status: number|null, code: string|null, message: string, local?: true } | null }>}
 */
export async function runInProbeContext(fn) {
  const store = { upstreamError: null };
  const value = await probeStorage.run(store, fn);
  return { value, upstreamError: store.upstreamError };
}

/**
 * Record the raw upstream error for classification. No-op outside a probe
 * context. Last write wins. Strings only for code/message.
 */
export function recordProbeUpstreamError({ status, code, message, local } = {}) {
  const store = probeStorage.getStore();
  if (!store) return;
  const entry = {
    status: Number.isFinite(status) ? status : null,
    code: typeof code === "string" ? code : null,
    message: typeof message === "string" ? message : String(message ?? ""),
  };
  if (local === true) entry.local = true;
  store.upstreamError = entry;
}
