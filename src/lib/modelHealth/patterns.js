// All classifier patterns live here (single file, config-driven).
// Precedence is enforced in classify.js, not by pattern order.
//
// Design (audit round 5): error text/codes NEVER authorize an action.
// The classifier labels a veto-clean not-found probe failure `not_found`,
// which verdict.js turns into a `review` suggestion like everything else.
// Text that merely looks retired / plan-denied becomes a `review`
// suggestion (possibly_discontinued / possibly_not_in_plan) — the user
// decides. There is deliberately NO bare "upgrade" entitlement rule and
// no path to an automatic `not_in_plan`.

// Capability/route mismatch wording — moved from
// src/app/api/models/test/ping.js (which re-imports it). Only these failures
// mean "wrong route for this model", never "model is gone".
export const CAPABILITY_MISMATCH_PATTERN =
  /does not support|not supported|unsupported|no such (?:endpoint|route|api)|unknown (?:endpoint|route)|method not allowed/i;

// Whole-body veto vocabulary. classify.js scans the ENTIRE raw body text
// (all nested fields, numeric codes' surroundings, metadata.raw,
// details[], ...) plus every parsed structured field and the message,
// lowercased, against these groups IN ORDER. Any hit → never destructive
// (account or transient). First matching group wins the reasonCode;
// ordering only picks the label, every group vetoes.
export const VETO_WORD_GROUPS = [
  { category: "account", reasonCode: "rate_limited", pattern: /rate[_ ]limit|ratelimit|rate[_ ]exceeded|request[_ ]rate|too many requests|throttl/ },
  { category: "account", reasonCode: "capacity", pattern: /capacity/ },
  { category: "account", reasonCode: "quota", pattern: /quota|limit|exceeded|exhausted|monthly|daily|premium|r[au]n out of|used up/ },
  { category: "account", reasonCode: "billing", pattern: /credit|balance|billing|payment|insufficient/ },
  { category: "account", reasonCode: "auth", pattern: /unauthenticated|unauthorized|not authorized|invalid[_ ]token|expired[_ ]token|token[^.]{0,24}expired|invalid[_ ]api[ _-]?key|api[ _-]?key|authentication|suspended|banned/ },
  { category: "account", reasonCode: "permission", pattern: /permission|forbidden|access|denied/ },
  // Account-shaped not-found errors ("Account not found", "Invalid
  // credentials", "organization ... does not exist") say nothing about the
  // model: a 404 about the account must never read as a retired model.
  { category: "account", reasonCode: "auth", pattern: /account|credential|organi[sz]ation|\borg\b|workspace|tenant|\buser\b|login|log in|sign[ _-]?in|session|project|\bkey\b|\btoken\b|subscription (?:has )?(?:expired|ended|cancel+ed|inactive)|trial|requested entity/ },
  { category: "account", reasonCode: "capacity", pattern: /capacity/ },
  { category: "transient", reasonCode: "timeout", pattern: /timeout|timed out/ },
  { category: "transient", reasonCode: "network", pattern: /network|econn|enotfound|socket/ },
  { category: "transient", reasonCode: "upstream_5xx", pattern: /overloaded|unavailable|try again|retry|temporarily|busy|maintenance|please wait|resend/ },
];

// Legacy message-vocabulary exports (kept for compatibility with older
// importers/tests; classify.js itself uses VETO_WORD_GROUPS over the
// whole body). Do not add new destructive rules here.
export const ACCOUNT_VOCAB_PATTERNS = [
  { reasonCode: "quota", pattern: /quota|resource (?:has been )?exhausted/i },
  { reasonCode: "billing", pattern: /insufficient (?:balance|credits?|funds)|credit insufficient|credit balance|balance too low|payment required|billing|not enough (?:credits?|balance|funds)|low (?:credit )?balance/i },
  { reasonCode: "rate_limited", pattern: /rate[_ ]limit|rate limited|too many requests|throttl/i },
  { reasonCode: "capacity", pattern: /\bcapacity\b/i },
  { reasonCode: "auth", pattern: /unauthorized|invalid[_ ](?:api[_-]?key|access token|token)|api[_-]?key (?:is )?(?:invalid|required|missing)|authentication (?:failed|error)|invalid credentials|token (?:expired|invalid)|expired token|account (?:is )?(?:suspended|banned|disabled)|suspended|banned/i },
  { reasonCode: "permission", pattern: /do not have access|does not have access|no access|access denied|permission|not authorized|\bforbidden\b/i },
];

export const PERMISSION_AMBIGUITY_PATTERN =
  /not found or no access|missing or no access|no access[^.]{0,40}not found|not found[^.]{0,40}no access|permission[^.]{0,40}not found/i;

export const TIMEOUT_PATTERN = /timed? ?out|timeout|ETIMEDOUT|aborted|abort/i;
export const NETWORK_PATTERN = /ECONNRESET|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|socket hang up|fetch failed|network/i;
export const OVERLOADED_PATTERN = /overloaded|server is overloaded/i;
export const UNAVAILABLE_PATTERN = /\bunavailable\b/i;

// Plan-denial WORDING — review evidence only (possibly_not_in_plan),
// never automatic disable evidence. The bare word "upgrade" is NOT here:
// "Upgrade your SDK to use model alpha!" must not read as a plan denial.
export const ENTITLEMENT_DENIAL_PATTERNS = [
  /not available on your (?:current )?plan/i,
  /not available on the (?:current )?plan/i,
  /your plan does not include/i,
  /your tier does not include/i,
  /tier does not include/i,
  /requires? (?:a |an |the )?(?:paid|pro|higher|premium|enterprise) (?:plan|tier|subscription)/i,
  /upgrade\s+to\s+(?:a\s+|an\s+|the\s+)?(?:paid|pro|higher|premium|enterprise)/i,
  /not included in your (?:subscription|plan|tier)/i,
  /available only (?:on|with|for) (?:a |an |the |your )?(?:paid|pro|higher|premium|enterprise) (?:plan|tier|subscription)/i,
];

// Retirement wording. Combined with an exact-token model mention this is
// REVIEW evidence (possibly_discontinued); alone it is nothing.
export const RETIREMENT_PATTERN = /does not exist|not found|deprecated|decommissioned|retired|no longer available/i;
export const RETIREMENT_DEPRECATION_PATTERN = /deprecat|decommission|retired|no longer available/i;

// Structured codes — REVIEW / not-found-probe evidence only. A code
// here never wins over a whole-body veto, and never removes a model by
// itself (catalog absence is also required — see classify.js).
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
