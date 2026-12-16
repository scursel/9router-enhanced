// All classifier patterns live here (single file, config-driven).
// Precedence is enforced in classify.js, not by pattern order.

// Capability/route mismatch wording — moved from
// src/app/api/models/test/ping.js (which re-imports it). Only these failures
// mean "wrong route for this model", never "model is gone".
export const CAPABILITY_MISMATCH_PATTERN =
  /does not support|not supported|unsupported|no such (?:endpoint|route|api)|unknown (?:endpoint|route)|method not allowed/i;

// Account-level evidence (quota / billing / auth / rate limit). Any hit is
// an account problem, never a model problem — checked first.
export const ACCOUNT_VOCAB_PATTERNS = [
  { reasonCode: "quota", pattern: /quota/i },
  { reasonCode: "billing", pattern: /insufficient (?:balance|credits?|funds)|credit insufficient|insufficient balance|payment required|billing/i },
  { reasonCode: "rate_limited", pattern: /rate[_ ]limit|too many requests|throttl/i },
  { reasonCode: "capacity", pattern: /no capacity|insufficient capacity|out of capacity|capacity (?:exceeded|unavailable|reached)/i },
  { reasonCode: "auth", pattern: /unauthorized|invalid (?:api[_-]?key|access token|token)|api[_-]?key (?:is )?(?:invalid|required|missing)|authentication (?:failed|error)|invalid credentials/i },
  { reasonCode: "auth", pattern: /account (?:is )?(?:suspended|banned|disabled)|suspended|banned/i },
];

// Structured account codes — a veto from the code field alone, even when the
// message also names the model with retirement wording (audit repro:
// HTTP 400 code `insufficient_quota` + "Model alpha not found" must never
// classify as discontinued). Matched as substrings of the normalized code.
export const ACCOUNT_CODE_PATTERNS = [
  { reasonCode: "quota", pattern: /quota/ },
  { reasonCode: "billing", pattern: /billing|payment_required|insufficient_(?:balance|credit|funds)|credit.*insufficient/ },
  { reasonCode: "rate_limited", pattern: /rate_limit|too_many_requests|throttl/ },
  { reasonCode: "capacity", pattern: /capacity/ },
  { reasonCode: "auth", pattern: /unauthorized|invalid_api_key|authentication|account_suspended|account_banned|invalid_credentials|access_denied/ },
];

// Structured transient codes (veto like account codes).
export const TRANSIENT_CODE_PATTERNS = [
  { reasonCode: "timeout", pattern: /timeout|timed_out/ },
  { reasonCode: "upstream_5xx", pattern: /overload|temporarily_unavailable|service_unavailable|server_error|internal_error/ },
  { reasonCode: "network", pattern: /network|connection_(?:reset|refused|failed)|econn|enotfound/ },
];

// Permission-ambiguous wording: the provider cannot distinguish "missing"
// from "not yours to see". Never destructive evidence.
export const PERMISSION_AMBIGUITY_PATTERN =
  /not found or no access|missing or no access|no access[^.]{0,40}not found|not found[^.]{0,40}no access|permission[^.]{0,40}not found/i;

// Transient evidence: timeouts and network failures.
export const TIMEOUT_PATTERN = /timed? ?out|timeout|ETIMEDOUT|aborted|abort/i;
export const NETWORK_PATTERN = /ECONNRESET|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|socket hang up|fetch failed|network/i;
export const OVERLOADED_PATTERN = /overloaded|server is overloaded/i;

// Explicit entitlement denials. Plan vocabulary alone ("upgrade", "tier")
// is NOT enough — classify.js additionally requires the message to name the
// model by exact token before this can yield not_in_plan.
export const ENTITLEMENT_DENIAL_PATTERNS = [
  /not available on your (?:current )?plan/i,
  /not available on the (?:current )?plan/i,
  /your plan does not include/i,
  /requires? a (?:paid|pro|higher|premium|enterprise) plan/i,
  /not included in your (?:subscription|plan)/i,
  /you do not have access to (?:the )?model/i,
];

// Retirement wording. Combined with an exact-token model mention (in
// classify.js) this is discontinued evidence; alone it is not.
export const RETIREMENT_PATTERN = /does not exist|not found|deprecated|decommissioned|retired|no longer available/i;
export const RETIREMENT_DEPRECATION_PATTERN = /deprecat|decommission|retired|no longer available/i;

// Structured provider codes — evidence comes ONLY from the code field,
// never from substrings of the message.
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
// for these, only the structured code field counts as model evidence.
export const PROVIDER_RULES = Object.freeze({
  commandcode: { structuredOnly: true },
  codex: { structuredOnly: true },
});
