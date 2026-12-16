// All classifier patterns live here (single file, config-driven).
// Precedence is enforced in classify.js, not by pattern order.
//
// Deny-by-default: quota / rate-limit / capacity / billing / auth /
// permission / access / transient evidence in ANY structured field
// (code, type, status string, details[].reason — normalized to
// lowercase snake_case by classify.js) or in the message VETOES any
// destructive verdict. Discontinued/not_in_plan require positive
// model-specific evidence after no veto fired.

// Capability/route mismatch wording — moved from
// src/app/api/models/test/ping.js (which re-imports it). Only these failures
// mean "wrong route for this model", never "model is gone".
export const CAPABILITY_MISMATCH_PATTERN =
  /does not support|not supported|unsupported|no such (?:endpoint|route|api)|unknown (?:endpoint|route)|method not allowed/i;

// Account-level evidence (quota / billing / auth / rate limit / capacity /
// access). Any hit is an account problem, never a model problem — checked
// before every destructive verdict.
export const ACCOUNT_VOCAB_PATTERNS = [
  { reasonCode: "quota", pattern: /quota|resource (?:has been )?exhausted/i },
  { reasonCode: "billing", pattern: /insufficient (?:balance|credits?|funds)|credit insufficient|credit balance|balance too low|payment required|billing|not enough (?:credits?|balance|funds)|low (?:credit )?balance/i },
  { reasonCode: "rate_limited", pattern: /rate[_ ]limit|rate limited|too many requests|throttl/i },
  { reasonCode: "capacity", pattern: /\bcapacity\b/i },
  { reasonCode: "auth", pattern: /unauthorized|invalid[_ ](?:api[_-]?key|access token|token)|api[_-]?key (?:is )?(?:invalid|required|missing)|authentication (?:failed|error)|invalid credentials|token (?:expired|invalid)|expired token|account (?:is )?(?:suspended|banned|disabled)|suspended|banned/i },
  // Access/permission wording: the provider may simply be hiding the model
  // from this account. Never plan evidence, never retirement evidence.
  { reasonCode: "permission", pattern: /do not have access|does not have access|no access|access denied|permission|not authorized|\bforbidden\b/i },
];

// Structured-field account vetoes — applied to EVERY normalized structured
// field (code, type, status string, each details[].reason), never just the
// code field: a veto token in `type` (e.g. insufficient_quota) must beat a
// discontinued code in `code` in the same response.
export const ACCOUNT_FIELD_PATTERNS = [
  { reasonCode: "quota", pattern: /quota|resource_exhausted/ },
  { reasonCode: "billing", pattern: /billing|payment|credit|balance|insufficient_(?:balance|credit|funds)/ },
  { reasonCode: "rate_limited", pattern: /rate_limit|too_many_requests|rate_limited|throttl/ },
  { reasonCode: "capacity", pattern: /capacity/ },
  { reasonCode: "permission", pattern: /permission|access_denied|no_access|not_authorized|forbidden/ },
  { reasonCode: "auth", pattern: /unauthorized|invalid_token|invalid_api_key|invalid_access_token|authentication|invalid_credentials|token_expired|expired_token|access_token_expired|account_suspended|account_banned|account_disabled|suspended|banned|(?:^|_)token(?:_|$)/ },
];

// Structured-field transient vetoes (veto like account fields).
export const TRANSIENT_FIELD_PATTERNS = [
  { reasonCode: "timeout", pattern: /timeout|timed_out|deadline_exceeded/ },
  { reasonCode: "upstream_5xx", pattern: /overload|unavailable|server_error|internal_error|temporarily/ },
  { reasonCode: "network", pattern: /network|connection_(?:reset|refused|failed|error)|econn|enotfound|socket/ },
];

// Permission-ambiguous wording: the provider cannot distinguish "missing"
// from "not yours to see". Never destructive evidence. (Subsumed in
// practice by the access veto in ACCOUNT_VOCAB_PATTERNS; kept exported
// for the explicit guard in classify.js.)
export const PERMISSION_AMBIGUITY_PATTERN =
  /not found or no access|missing or no access|no access[^.]{0,40}not found|not found[^.]{0,40}no access|permission[^.]{0,40}not found/i;

// Transient evidence: timeouts and network failures.
export const TIMEOUT_PATTERN = /timed? ?out|timeout|ETIMEDOUT|aborted|abort/i;
export const NETWORK_PATTERN = /ECONNRESET|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|socket hang up|fetch failed|network/i;
export const OVERLOADED_PATTERN = /overloaded|server is overloaded/i;
export const UNAVAILABLE_PATTERN = /\bunavailable\b/i;

// Explicit plan/entitlement evidence. Plan vocabulary alone ("upgrade",
// "tier") needs the exact model token in the message (enforced in
// classify.js). Generic access wording ("you do not have access to the
// model") is deliberately NOT here — it is a veto, never plan evidence.
export const ENTITLEMENT_DENIAL_PATTERNS = [
  /not available on your (?:current )?plan/i,
  /not available on the (?:current )?plan/i,
  /your plan does not include/i,
  /your tier does not include/i,
  /tier does not include/i,
  /requires? (?:a |an |the )?(?:paid|pro|higher|premium|enterprise) (?:plan|tier|subscription)/i,
  /not included in your (?:subscription|plan|tier)/i,
  /available only (?:on|with|for) (?:a |an |the |your )?(?:paid|pro|higher|premium|enterprise) (?:plan|tier|subscription)/i,
  /upgrade/i,
];

// Retirement wording. Combined with an exact-token model mention (in
// classify.js) this is discontinued evidence; alone it is not.
export const RETIREMENT_PATTERN = /does not exist|not found|deprecated|decommissioned|retired|no longer available/i;
export const RETIREMENT_DEPRECATION_PATTERN = /deprecat|decommission|retired|no longer available/i;

// Structured provider codes — evidence comes ONLY from structured fields
// (any of code/type/status/reason, normalized), never from substrings of
// the message. A code here never wins over a veto in any other field.
export const STRUCTURED_PLAN_CODES = new Set([
  "model_not_available_on_plan",
  "plan_not_supported",
  "not_available_on_plan",
  "model_not_in_plan",
  "plan_required",
  "subscription_required",
]);

export const STRUCTURED_DISCONTINUED_CODES = new Map([
  ["model_not_found", "model_not_found"],
  ["model_deprecated", "model_deprecated"],
  ["model_decommissioned", "model_deprecated"],
]);

// Providers whose executors synthesize statuses/codes from message text
// (commandcode maps any "not found" to 404; codex has model-unrelated 404s):
// for these, only structured fields count as model evidence (vetoes from
// the message still apply).
export const PROVIDER_RULES = Object.freeze({
  commandcode: { structuredOnly: true },
  codex: { structuredOnly: true },
});
