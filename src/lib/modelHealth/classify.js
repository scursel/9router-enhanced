// Pure probe-failure classifier. Deny by default: a false "inconclusive"
// is cheap, a false delete is not. Precedence:
//   0. VETO — account/transient evidence in ANY structured field
//      (code, type, status string, details[].reason; normalized
//      camelCase/snake/SCREAMING -> one snake_case form) beats every
//      destructive code in any other field.
//   1. VETO — account statuses (401/402/429) and transient statuses
//      (408, 5xx, 0).
//   2. VETO — account/access vocabulary in the message (quota, billing,
//      credit, capacity, rate limit, auth/token, permission/access,
//      suspended), then transient vocabulary (timeout/network/overload/
//      unavailable).
//   3. Capability (405 / capability wording) -> inconclusive-grade.
//   4. not_in_plan POSITIVE evidence only: a structured plan code in any
//      field, or explicit plan/tier/upgrade wording naming the exact
//      model. Generic access wording is a veto (step 2), never this.
//   5. 403 fallback -> account/permission. Blocks discontinued, but a
//      structured plan code (step 4) still wins over the bare status.
//   6. discontinued POSITIVE evidence only: a structured discontinued
//      code in any field, or the exact model named with retirement
//      wording — never with access/permission wording (step 2 vetoed).
//   7. Inconclusive.
// Status alone never yields discontinued/not_in_plan. Local errors
// (no upstream response) never yield them either. For structuredOnly
// providers only structured fields count as model evidence (vetoes from
// the message still apply).

import {
  CAPABILITY_MISMATCH_PATTERN,
  ACCOUNT_VOCAB_PATTERNS,
  ACCOUNT_FIELD_PATTERNS,
  TRANSIENT_FIELD_PATTERNS,
  PERMISSION_AMBIGUITY_PATTERN,
  TIMEOUT_PATTERN,
  NETWORK_PATTERN,
  OVERLOADED_PATTERN,
  UNAVAILABLE_PATTERN,
  ENTITLEMENT_DENIAL_PATTERNS,
  RETIREMENT_PATTERN,
  RETIREMENT_DEPRECATION_PATTERN,
  STRUCTURED_PLAN_CODES,
  STRUCTURED_DISCONTINUED_CODES,
  PROVIDER_RULES,
} from "./patterns.js";

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Normalize a structured error field to one form: lowercase snake_case.
 * "rateLimitExceeded" -> "rate_limit_exceeded", "UNAVAILABLE" ->
 * "unavailable", "insufficient_quota" stays. Non-strings -> null.
 */
export function normalizeProbeCode(value) {
  if (typeof value !== "string") return null;
  const normalized = value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  return normalized === "" ? null : normalized;
}

// Exact-token mention: boundaries exclude [A-Za-z0-9._/-] on both sides, so
// "gpt-4" matches neither "gpt-4o" nor "gpt-4/mini", and a bare id does not
// match only as the tail of a slash-qualified "provider/gpt-4" mention.
export function mentionsModelExactToken(message, modelId) {
  if (!message || !modelId) return false;
  const re = new RegExp(`(?<![A-Za-z0-9._/-])${escapeRegExp(modelId)}(?![A-Za-z0-9._/-])`, "i");
  return re.test(message);
}

/**
 * @param {{ providerId: string, modelId: string, status: number|null,
 *   code?: string|null, type?: string|null, statusField?: string|null,
 *   reasons?: string[], message: string, local?: boolean }} input
 * @returns {{ category: "discontinued"|"not_in_plan"|"account"|"transient"|"capability"|"inconclusive", reasonCode: string }}
 */
export function classifyProbeFailure({ providerId, modelId, status, code, type, statusField, reasons, message, local } = {}) {
  const msg = typeof message === "string" ? message : "";
  const st = Number.isFinite(status) ? status : null;
  const structuredOnly = PROVIDER_RULES[providerId]?.structuredOnly === true;
  const fields = [code, type, statusField, ...(Array.isArray(reasons) ? reasons : [])]
    .map(normalizeProbeCode)
    .filter(Boolean);

  // 0. Structured-field vetoes: any field, any veto vocabulary. A vetoed
  //    response can never remove/disable a model, whatever other fields say.
  for (const field of fields) {
    for (const { reasonCode, pattern } of ACCOUNT_FIELD_PATTERNS) {
      if (pattern.test(field)) return { category: "account", reasonCode };
    }
  }
  for (const field of fields) {
    for (const { reasonCode, pattern } of TRANSIENT_FIELD_PATTERNS) {
      if (pattern.test(field)) return { category: "transient", reasonCode };
    }
  }

  // 1. Account / transient statuses veto destructive evidence too.
  if (st === 401) return { category: "account", reasonCode: "auth" };
  if (st === 402) return { category: "account", reasonCode: "billing" };
  if (st === 429) return { category: "account", reasonCode: "rate_limited" };
  if (st === 408) return { category: "transient", reasonCode: "timeout" };
  if (st !== null && st >= 500) return { category: "transient", reasonCode: "upstream_5xx" };

  // 2. Message vetoes: account/access vocabulary, then transient vocabulary.
  for (const { reasonCode, pattern } of ACCOUNT_VOCAB_PATTERNS) {
    if (pattern.test(msg)) return { category: "account", reasonCode };
  }
  if (TIMEOUT_PATTERN.test(msg)) return { category: "transient", reasonCode: "timeout" };
  if (NETWORK_PATTERN.test(msg)) return { category: "transient", reasonCode: "network" };
  if (OVERLOADED_PATTERN.test(msg) || UNAVAILABLE_PATTERN.test(msg)) {
    return { category: "transient", reasonCode: "upstream_5xx" };
  }
  if (st === 0) return { category: "transient", reasonCode: "network" };

  // 3. Capability (wrong route/kind — says nothing about the model).
  if (st === 405 || CAPABILITY_MISMATCH_PATTERN.test(msg)) {
    return { category: "capability", reasonCode: "capability" };
  }

  if (!local) {
    // 4. not_in_plan positive evidence: structured plan code in ANY field,
    //    or entitlement wording naming the exact model. (Access wording
    //    already vetoed at step 2, so it can never reach this branch.)
    if (fields.some((f) => STRUCTURED_PLAN_CODES.has(f))) {
      return { category: "not_in_plan", reasonCode: "not_in_plan" };
    }
    if (!structuredOnly && mentionsModelExactToken(msg, modelId)
      && ENTITLEMENT_DENIAL_PATTERNS.some((p) => p.test(msg))) {
      return { category: "not_in_plan", reasonCode: "not_in_plan" };
    }
  }

  // 5. A bare 403 is an account permission problem. It blocks discontinued
  //    evidence below, but not the structured plan code handled above.
  //    Permission-ambiguous wording ("not found or no access") is likewise
  //    never destructive (the access veto at step 2 normally fires first).
  if (PERMISSION_AMBIGUITY_PATTERN.test(msg)) {
    return { category: "inconclusive", reasonCode: "unknown" };
  }
  if (st === 403) return { category: "account", reasonCode: "permission" };

  if (!local) {
    // 6. Discontinued positive evidence: structured code in ANY field, or
    //    the exact model named with retirement wording.
    for (const field of fields) {
      const reasonCode = STRUCTURED_DISCONTINUED_CODES.get(field);
      if (reasonCode) return { category: "discontinued", reasonCode };
    }
    if (!structuredOnly && mentionsModelExactToken(msg, modelId) && RETIREMENT_PATTERN.test(msg)) {
      return {
        category: "discontinued",
        reasonCode: RETIREMENT_DEPRECATION_PATTERN.test(msg) ? "model_deprecated" : "model_not_found",
      };
    }
  }

  // 7. Everything else: report only, never act.
  return { category: "inconclusive", reasonCode: "unknown" };
}
