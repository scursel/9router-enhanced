// Pure probe-failure classifier. Deny by default: a false "inconclusive"
// is cheap, a false delete is not.
//
// Automatic remove/disable is allowed ONLY for an allowlisted provider
// whose EXACT structured signature matches (signatures.js) AND after the
// whole-body veto found nothing. Everything that merely looks retired or
// plan-denied by text becomes `review` (possibly_discontinued /
// possibly_not_in_plan) — the sweep records it and the user decides.
//
// Precedence:
//   0. WHOLE-BODY VETO — veto vocabulary anywhere in the entire raw body
//      text (all nested fields, metadata.raw, details[], numeric-code
//      surroundings) plus every parsed field and the message → account /
//      transient. Never destructive, whatever structured codes say.
//   1. STATUS / NUMERIC VETO — 401/402/408/429/5xx in the raw HTTP status,
//      the executor-parsed status, any other captured status, a numeric
//      code field, or a numeric code/status nested anywhere in the raw
//      JSON → account / transient. (403 is handled at step 4.)
//   2. Capability (405 / capability wording) → inconclusive-grade.
//   3. SIGNATURES (non-local, allowlisted providers only): exact
//      discontinued signature → discontinued; structured plan code →
//      not_in_plan.
//   4. Bare 403 (status or numeric): plan-ish evidence → review
//      possibly_not_in_plan; otherwise account/permission.
//   5. REVIEW suggestions (non-local): retired-looking structured code or
//      retirement wording naming the exact model → possibly_discontinued;
//      plan-looking code or entitlement wording naming the model →
//      possibly_not_in_plan.
//   6. Inconclusive.
// Status alone never yields discontinued/not_in_plan. Local errors (no
// upstream response) never yield destructive or review verdicts.

import {
  CAPABILITY_MISMATCH_PATTERN,
  VETO_WORD_GROUPS,
  ENTITLEMENT_DENIAL_PATTERNS,
  RETIREMENT_PATTERN,
  STRUCTURED_PLAN_CODES,
  STRUCTURED_DISCONTINUED_CODES,
} from "./patterns.js";
import {
  matchDiscontinuedSignature,
  matchPlanSignature,
} from "./signatures.js";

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

const NUMERIC_CODE_KEY = /^(code|status|statuscode|httpstatus|http_status)$/i;

// Collect every numeric HTTP-ish code hiding in the raw body: numbers (or
// numeric strings) under code/status-like keys at ANY depth, plus a text
// fallback for bodies that are not clean JSON. This is what stops
// CommandCode's HTTP 400 {code: 429, type: "model_not_found"}.
function collectNumericCodes(rawBody, out) {
  if (typeof rawBody !== "string" || rawBody === "") return;
  try {
    const parsed = JSON.parse(rawBody);
    const walk = (value, key, depth) => {
      if (depth > 10 || value === null || value === undefined) return;
      if (Array.isArray(value)) {
        for (const item of value) walk(item, key, depth + 1);
        return;
      }
      if (typeof value === "object") {
        for (const [k, v] of Object.entries(value)) walk(v, k, depth + 1);
        return;
      }
      if (!key || !NUMERIC_CODE_KEY.test(key)) return;
      const n = typeof value === "number" ? value
        : (typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : null);
      if (n !== null && Number.isFinite(n)) out.add(n);
    };
    walk(parsed, "", 0);
  } catch { /* fall through to the text scan below */ }
  const text = rawBody.toLowerCase();
  for (const m of text.matchAll(/"(?:code|status|statuscode|httpstatus|http_status)"\s*:\s*(\d{3})\b/g)) {
    out.add(Number(m[1]));
  }
}

/**
 * @param {{ providerId: string, modelId: string, status: number|null,
 *   parsedStatus?: number|null, statuses?: number[],
 *   code?: string|null, type?: string|null, statusField?: string|null,
 *   reasons?: string[], message: string, rawBody?: string|null, local?: boolean }} input
 * @returns {{ category: "discontinued"|"not_in_plan"|"review"|"account"|"transient"|"capability"|"inconclusive", reasonCode: string }}
 */
export function classifyProbeFailure({ providerId, modelId, status, parsedStatus, statuses, code, type, statusField, reasons, message, rawBody, local } = {}) {
  const msg = typeof message === "string" ? message : "";
  const st = Number.isFinite(status) ? status : null;
  const reasonList = Array.isArray(reasons) ? reasons : [];
  const fields = [code, type, statusField, ...reasonList]
    .map(normalizeProbeCode)
    .filter(Boolean);
  const normCode = normalizeProbeCode(typeof code === "string" ? code : null);
  const normType = normalizeProbeCode(typeof type === "string" ? type : null);

  // 0a. Structured-field vetoes first (historical label precedence):
  //     a veto token in code/type/status/reasons labels the result even
  //     when the HTTP status would label it differently.
  const fieldHaystack = fields.join(" ");
  for (const { category, reasonCode, pattern } of VETO_WORD_GROUPS) {
    if (pattern.test(fieldHaystack)) return { category, reasonCode };
  }

  // 1. Status / numeric vetoes (403 deferred to step 4).
  const numericCodes = new Set();
  for (const s of [st, Number.isFinite(parsedStatus) ? parsedStatus : null, ...(Array.isArray(statuses) ? statuses : [])]) {
    if (Number.isFinite(s)) numericCodes.add(s);
  }
  for (const f of fields) {
    if (/^\d+$/.test(f)) numericCodes.add(Number(f));
  }
  collectNumericCodes(rawBody, numericCodes);
  if (numericCodes.has(401)) return { category: "account", reasonCode: "auth" };
  if (numericCodes.has(402)) return { category: "account", reasonCode: "billing" };
  if (numericCodes.has(429)) return { category: "account", reasonCode: "rate_limited" };
  if (numericCodes.has(408)) return { category: "transient", reasonCode: "timeout" };
  for (const n of numericCodes) {
    if (n >= 500) return { category: "transient", reasonCode: "upstream_5xx" };
  }
  // 0b. Whole-body veto: the ENTIRE raw body text plus every parsed field
  //    and the message. Nested vetoes (metadata.raw, details[], sibling
  //    fields an executor dropped) all land here. In-memory only — the
  //    raw body never leaves the probe.
  const haystack = [
    typeof rawBody === "string" ? rawBody : "",
    msg,
    typeof code === "string" ? code : "",
    typeof type === "string" ? type : "",
    typeof statusField === "string" ? statusField : "",
    ...reasonList.filter((r) => typeof r === "string"),
    ...fields,
  ].join(" ").toLowerCase();
  for (const { category, reasonCode, pattern } of VETO_WORD_GROUPS) {
    if (pattern.test(haystack)) return { category, reasonCode };
  }
  if (st === 0) return { category: "transient", reasonCode: "network" };


  // 2. Capability (wrong route/kind — says nothing about the model).
  if (numericCodes.has(405) || CAPABILITY_MISMATCH_PATTERN.test(msg)) {
    return { category: "capability", reasonCode: "capability" };
  }

  const mentions = mentionsModelExactToken(msg, modelId);
  const planIsh = fields.some((f) => STRUCTURED_PLAN_CODES.has(f))
    || (mentions && ENTITLEMENT_DENIAL_PATTERNS.some((p) => p.test(msg)));
  const discontinuedIsh = fields.some((f) => STRUCTURED_DISCONTINUED_CODES.has(f))
    || (mentions && RETIREMENT_PATTERN.test(msg));

  if (!local) {
    // 3. Allowlisted exact signatures — the ONLY automatic path.
    const ctx = { status: st, code: normCode, type: normType, fields, message: msg, modelId };
    const discReason = matchDiscontinuedSignature(providerId, ctx);
    if (discReason) return { category: "discontinued", reasonCode: discReason };
    if (matchPlanSignature(providerId, ctx)) {
      return { category: "not_in_plan", reasonCode: "not_in_plan" };
    }
  }

  // 4. Bare 403: an account permission problem unless the evidence is
  //    plan-shaped — plan-shaped TEXT at 403 is a review suggestion,
  //    never an automatic disable (that needs step 3's signature).
  if (st === 403 || numericCodes.has(403)) {
    if (!local && planIsh) return { category: "review", reasonCode: "possibly_not_in_plan" };
    return { category: "account", reasonCode: "permission" };
  }

  if (!local) {
    // 5. Review suggestions: probably discontinued / probably not in
    //    plan by text or non-signature structured code. The user decides.
    if (discontinuedIsh) return { category: "review", reasonCode: "possibly_discontinued" };
    if (planIsh) return { category: "review", reasonCode: "possibly_not_in_plan" };
  }

  // 6. Everything else: report only, never act.
  return { category: "inconclusive", reasonCode: "unknown" };
}
