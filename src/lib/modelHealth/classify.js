// Pure probe-failure classifier. First match wins, in this order:
//   0. structured account/transient CODE veto (quota/rate-limit/capacity/
//      billing/auth/transient codes veto even retirement wording naming
//      the model — user rule: those errors NEVER remove/disable a model)
//   1. account (auth/billing/quota/rate-limit evidence, 403 default)
//   2. transient (5xx, 408, timeout, network)
//   3. capability (405 / capability wording)
//   4. not_in_plan (structured plan code, or entitlement denial naming the model)
//   5. permission ambiguity (403 generic, "not found or no access") → never destructive
//   6. discontinued (structured code, or retirement wording naming the model)
//   7. inconclusive
// Status alone never yields discontinued/not_in_plan. Local errors
// (no upstream response) never yield them either. For structuredOnly
// providers only the code field counts as model evidence.

import {
  CAPABILITY_MISMATCH_PATTERN,
  ACCOUNT_VOCAB_PATTERNS,
  ACCOUNT_CODE_PATTERNS,
  TRANSIENT_CODE_PATTERNS,
  PERMISSION_AMBIGUITY_PATTERN,
  TIMEOUT_PATTERN,
  NETWORK_PATTERN,
  OVERLOADED_PATTERN,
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

// Exact-token mention: boundaries exclude [A-Za-z0-9._/-] on both sides, so
// "gpt-4" matches neither "gpt-4o" nor "gpt-4/mini", and a bare id does not
// match only as the tail of a slash-qualified "provider/gpt-4" mention.
export function mentionsModelExactToken(message, modelId) {
  if (!message || !modelId) return false;
  const re = new RegExp(`(?<![A-Za-z0-9._/-])${escapeRegExp(modelId)}(?![A-Za-z0-9._/-])`, "i");
  return re.test(message);
}

/**
 * @param {{ providerId: string, modelId: string, status: number|null, code: string|null, message: string, local?: boolean }} input
 * @returns {{ category: "discontinued"|"not_in_plan"|"account"|"transient"|"capability"|"inconclusive", reasonCode: string }}
 */
export function classifyProbeFailure({ providerId, modelId, status, code, message, local } = {}) {
  const msg = typeof message === "string" ? message : "";
  const st = Number.isFinite(status) ? status : null;
  const structuredOnly = PROVIDER_RULES[providerId]?.structuredOnly === true;
  const normCode = typeof code === "string" ? code.toLowerCase() : null;

  // 0. Structured account/transient codes veto everything, including
  //    retirement wording in the same response.
  if (normCode) {
    for (const { reasonCode, pattern } of ACCOUNT_CODE_PATTERNS) {
      if (pattern.test(normCode)) return { category: "account", reasonCode };
    }
    for (const { reasonCode, pattern } of TRANSIENT_CODE_PATTERNS) {
      if (pattern.test(normCode)) return { category: "transient", reasonCode };
    }
  }

  // 1. Account evidence wins over everything.
  if (st === 401) return { category: "account", reasonCode: "auth" };
  if (st === 402) return { category: "account", reasonCode: "billing" };
  if (st === 429) return { category: "account", reasonCode: "rate_limited" };
  for (const { reasonCode, pattern } of ACCOUNT_VOCAB_PATTERNS) {
    if (pattern.test(msg)) return { category: "account", reasonCode };
  }

  // 2. Transient.
  if (st === 408) return { category: "transient", reasonCode: "timeout" };
  if (st !== null && st >= 500) return { category: "transient", reasonCode: "upstream_5xx" };
  if (TIMEOUT_PATTERN.test(msg)) return { category: "transient", reasonCode: "timeout" };
  if (NETWORK_PATTERN.test(msg)) return { category: "transient", reasonCode: "network" };
  if (OVERLOADED_PATTERN.test(msg)) return { category: "transient", reasonCode: "upstream_5xx" };
  if (st === 0) return { category: "transient", reasonCode: "network" };

  // 3. Capability (wrong route/kind — says nothing about the model).
  if (st === 405 || CAPABILITY_MISMATCH_PATTERN.test(msg)) {
    return { category: "capability", reasonCode: "capability" };
  }

  if (!local) {
    // 4. Not in plan: structured code, or entitlement denial naming the model.
    if (normCode && STRUCTURED_PLAN_CODES.has(normCode)) {
      return { category: "not_in_plan", reasonCode: "not_in_plan" };
    }
    if (!structuredOnly && mentionsModelExactToken(msg, modelId)
      && ENTITLEMENT_DENIAL_PATTERNS.some((p) => p.test(msg))) {
      return { category: "not_in_plan", reasonCode: "not_in_plan" };
    }
  }

  // 5. Permission ambiguity is never destructive: a generic 403 (even with a
  //    discontinued-looking structured code) is an account problem, and
  //    "not found or no access" wording proves neither.
  if (PERMISSION_AMBIGUITY_PATTERN.test(msg)) {
    return { category: "inconclusive", reasonCode: "unknown" };
  }
  if (st === 403) return { category: "account", reasonCode: "permission" };

  if (!local) {
    // 6. Discontinued: structured code, or model named + retirement wording.
    if (normCode && STRUCTURED_DISCONTINUED_CODES.has(normCode)) {
      return { category: "discontinued", reasonCode: STRUCTURED_DISCONTINUED_CODES.get(normCode) };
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
