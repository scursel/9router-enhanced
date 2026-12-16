// Model-health sweep constants (plan Global Constraints). The sweep probes
// sequentially and slowly; CONFIRM_MIN_GAP_MS is measured from the END of
// pass 1 to the start of the confirmation pass (manual mode).

export const PROBE_DELAY_MS = 3000;
export const CONFIRM_MIN_GAP_MS = 60000;
export const ACCOUNT_STREAK_ABORT = 3;
export const SUSPICIOUS_RATIO = 0.8;
export const SUSPICIOUS_MIN_TESTED = 5;
export const CATALOG_ABSENCE_MAX_FRACTION = 0.3;
export const CATALOG_ABSENCE_MAX_COUNT = 5;
export const CATALOG_ABSENCE_FRACTION_MIN_KNOWN = 10;
export const PROBE_TIMEOUT_MS = 15000;
export const PROBE_SEMAPHORE_WAIT_MS = 5000;
export const LEASE_TTL_MS = 10 * 60_000;

// The only reason vocabulary ever persisted, logged or returned by the
// sweep. Raw upstream error text is never stored — only these codes plus a
// numeric HTTP status.
export const REASON_CODES = Object.freeze([
  "model_not_found",
  "model_deprecated",
  "not_in_plan",
  "quota",
  "rate_limited",
  "billing",
  "auth",
  "permission",
  "upstream_5xx",
  "timeout",
  "network",
  "capability",
  "gateway_no_credentials",
  "cooldown",
  "capacity",
  "refresh_failed",
  "untestable_kind",
  "possibly_discontinued",
  "possibly_not_in_plan",
  "unknown",
  "conflicting_verdicts",
  "lease_lost",
]);
