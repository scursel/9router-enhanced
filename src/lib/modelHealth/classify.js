// Pure probe-failure classifier. First match wins, in this order:
//   1. account (auth/billing/quota/rate-limit evidence, 403 default)
//   2. transient (5xx, timeout, network)
//   3. capability (405 / capability wording)
//   4. not_in_plan (structured plan code, or entitlement denial naming the model)
//   5. discontinued (structured code, or retirement wording naming the model)
//   6. inconclusive
// Status alone never yields discontinued/not_in_plan. Local errors
// (no upstream response) never yield them either. For structuredOnly
// providers only the code field counts as model evidence.

import {
  CAPABILITY_MISMATCH_PATTERN,
  ACCOUNT_VOCAB_PATTERNS,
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

// Exact-token mention: boundaries exclude [A-Za-z0-9._-] on both sides, so
// "gpt-4" does not match inside "gpt-4o".
export function mentionsModelExactToken(message, modelId) {
  if (!message || !modelId) return false;
  const re = new RegExp(`(?<![A-Za-z0-9._-])${escapeRegExp(modelId)}(?![A-Za-z0-9._-])`, "i");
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

  // 1. Account evidence wins over everything.
  if (st === 401) return { category: "account", reasonCode: "auth" };
  if (st === 402) return { category: "account", reasonCode: "billing" };
  if (st === 429) return { category: "account", reasonCode: "rate_limited" };
  for (const { reasonCode, pattern } of ACCOUNT_VOCAB_PATTERNS) {
    if (pattern.test(msg)) return { category: "account", reasonCode };
  }

  // 2. Transient.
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

    // Structured discontinued evidence beats the generic 403 default below.
    if (normCode && STRUCTURED_DISCONTINUED_CODES.has(normCode)) {
      return { category: "discontinued", reasonCode: STRUCTURED_DISCONTINUED_CODES.get(normCode) };
    }
  }

  // 403 not matched above is a generic permission/account problem.
  if (st === 403) return { category: "account", reasonCode: "permission" };

  // 5. Discontinued by message: model named + retirement wording.
  if (!local && !structuredOnly && mentionsModelExactToken(msg, modelId) && RETIREMENT_PATTERN.test(msg)) {
    return {
      category: "discontinued",
      reasonCode: RETIREMENT_DEPRECATION_PATTERN.test(msg) ? "model_deprecated" : "model_not_found",
    };
  }

  // 6. Everything else: report only, never act.
  return { category: "inconclusive", reasonCode: "unknown" };
}
