// Pure probe-failure classifier. Deny by default: a false "inconclusive"
// is cheap, a false delete is not.
//
// Automatic removal is NEVER decided here. This classifier only labels
// ONE account's probe result:
//
//   - account / transient / capability / inconclusive — vetoes and
//     non-evidence; they block any action downstream.
//   - not_found — the probe failed with a not-found CLASS (HTTP 404 or a
//     structured model_not_found / model_deprecated code) and the
//     whole-body veto found nothing. This is only a probe-level signal:
//     it becomes a `review` suggestion downstream (verdict.js) and never
//     authorizes an automatic removal.
//   - review — probably discontinued / probably not in plan by text or
//     non-404 structured codes. Recorded for the user, never applied.
//
// "Not in plan" is NEVER an automatic verdict at any layer: plan-looking
// evidence is always `review` (possibly_not_in_plan) and only the user
// disables. There is no provider signature allowlist anymore (audit
// round 4): executor rewrites proved error text/codes cannot be trusted
// to distinguish account failures from retired models.
//
// Precedence (top wins):
//   0. Structured-field vetoes (code/type/status/reasons labels).
//   1. Status/numeric vetoes — 401/402/408/429/5xx anywhere (raw HTTP,
//      executor-parsed, any captured status, numeric code field, or a
//      numeric code nested anywhere in the raw JSON, incl. serialized
//      nested bodies).
//   0b. Whole-body veto — veto vocabulary anywhere in the ENTIRE raw
//      body text plus every parsed field and the message.
//   2. 403 ANYWHERE (status or nested numeric) — before every positive:
//      always account permission, never a suggestion.
//   3. Capability (405 / capability wording) → capability.
//   4. Structured plan code → review possibly_not_in_plan (plan evidence
//      blocks removal even at 404).
//   5. Not-found class (404 or structured discontinued code) → not_found.
//   6. Text-only retirement/plan wording naming the model → review.
//   7. Inconclusive.
// Local errors (no upstream response) never yield not_found/review.

import {
  CAPABILITY_MISMATCH_PATTERN,
  VETO_WORD_GROUPS,
  ENTITLEMENT_DENIAL_PATTERNS,
  RETIREMENT_PATTERN,
  STRUCTURED_PLAN_CODES,
  STRUCTURED_DISCONTINUED_CODES,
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

const NUMERIC_CODE_KEY = /^(code|status|statuscode|status_code|httpstatus|http_status|error_?code|err_?code|errorstatus|error_status)$/i;

// Collect every numeric HTTP-ish code hiding in the raw body: numbers (or
// numeric strings) under code/status-like keys at ANY depth, plus a text
// fallback for bodies that are not clean JSON and for serialized nested
// bodies (metadata.raw as a JSON string: \"status_code\": 429). This is
// what stops CommandCode's HTTP 400 {code: 429, type: "model_not_found"}.
// Numbers found by the TEXT scans (not a parsed JSON key) are veto-only:
// they can block a suggestion (401/402/403/408/429/5xx) but never create
// one — "decode: 404 bytes" or "HTTP 404" in free text is no evidence.
const TEXT_VETO_CODES = new Set([401, 402, 403, 408, 429]);
const isVetoCode = (n) => TEXT_VETO_CODES.has(n) || (n >= 500 && n <= 599);

function collectNumericCodes(rawBody, out) {
  if (typeof rawBody !== "string" || rawBody === "") return;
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
    // A serialized nested body (metadata.raw = "{\"status\":\"429\"}") is
    // walked as JSON too, at any depth.
    if (typeof value === "string" && /^\s*[[{]/.test(value)) {
      try { walk(JSON.parse(value), "", depth + 1); return; } catch { /* plain string */ }
    }
    if (!key || !NUMERIC_CODE_KEY.test(key)) return;
    const n = typeof value === "number" ? value
      : (typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : null);
    if (n !== null && Number.isFinite(n)) out.add(n);
  };
  try { walk(JSON.parse(rawBody), "", 0); } catch { /* fall through to the text scan below */ }
  // Text fallback for bodies that are not clean JSON: the value may be a
  // bare number or a quoted (possibly escaped) numeric string.
  const text = rawBody.toLowerCase();
  const addVeto = (n) => { if (isVetoCode(n)) out.add(n); };
  for (const m of text.matchAll(/(?<![a-z0-9_])\\*["']?(?:code|status|statuscode|status_code|httpstatus|http_status|error_?code|err_?code|errorstatus|error_status)\\*["']?\s*[:=]\s*\\*["']?(\d{3})\b/g)) {
    addVeto(Number(m[1]));
  }
  // "HTTP 403" / "HTTP/1.1 429" / "status 429" written only as text.
  for (const m of text.matchAll(/(?<![a-z0-9_])(?:http(?:\/\d(?:\.\d)?)?|status)\s*:?\s*(\d{3})\b/g)) {
    addVeto(Number(m[1]));
  }
}

/**
 * @param {{ providerId: string, modelId: string, status: number|null,
 *   parsedStatus?: number|null, statuses?: number[],
 *   code?: string|null, type?: string|null, statusField?: string|null,
 *   reasons?: string[], message: string, rawBody?: string|null, local?: boolean }} input
 * @returns {{ category: "not_found"|"review"|"account"|"transient"|"capability"|"inconclusive", reasonCode: string }}
 */
export function classifyProbeFailure({ providerId, modelId, status, parsedStatus, statuses, code, type, statusField, reasons, message, rawBody, local } = {}) {
  const msg = typeof message === "string" ? message : "";
  const st = Number.isFinite(status) ? status : null;
  const reasonList = Array.isArray(reasons) ? reasons : [];
  const fields = [code, type, statusField, ...reasonList]
    .map(normalizeProbeCode)
    .filter(Boolean);

  // 0. Structured-field vetoes first (historical label precedence):
  //    a veto token in code/type/status/reasons labels the result even
  //    when the HTTP status would label it differently.
  const fieldHaystack = fields.join(" ");
  for (const { category, reasonCode, pattern } of VETO_WORD_GROUPS) {
    if (pattern.test(fieldHaystack)) return { category, reasonCode };
  }

  // 1. Status / numeric vetoes (403 deferred to step 2, still BEFORE
  //    every positive below).
  const numericCodes = new Set();
  for (const s of [st, Number.isFinite(parsedStatus) ? parsedStatus : null, ...(Array.isArray(statuses) ? statuses : [])]) {
    if (Number.isFinite(s)) numericCodes.add(s);
  }
  for (const f of fields) {
    if (/^\d+$/.test(f)) numericCodes.add(Number(f));
  }
  collectNumericCodes(rawBody, numericCodes);
  collectNumericCodes(msg, numericCodes);
  if (numericCodes.has(401)) return { category: "account", reasonCode: "auth" };
  if (numericCodes.has(402)) return { category: "account", reasonCode: "billing" };
  if (numericCodes.has(429)) return { category: "account", reasonCode: "rate_limited" };
  if (numericCodes.has(408)) return { category: "transient", reasonCode: "timeout" };
  for (const n of numericCodes) {
    // Bounded: vendor codes like Mistral's "1500" are not HTTP 5xx.
    if (n >= 500 && n <= 599) return { category: "transient", reasonCode: "upstream_5xx" };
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
  // An HTML page (CDN / proxy / gateway error page) is never the provider
  // API talking about the model.
  if (/<(?:!doctype|html|head|body)\b/i.test(typeof rawBody === "string" ? rawBody : "") || /<(?:!doctype|html)\b/i.test(msg)) {
    return { category: "transient", reasonCode: "network" };
  }

  const mentions = mentionsModelExactToken(msg, modelId);
  const hasPlanCode = fields.some((f) => STRUCTURED_PLAN_CODES.has(f));
  const planIsh = hasPlanCode
    || (mentions && ENTITLEMENT_DENIAL_PATTERNS.some((p) => p.test(msg)));
  const discontinuedField = fields.find((f) => STRUCTURED_DISCONTINUED_CODES.has(f)) || null;
  const discontinuedIsh = discontinuedField !== null
    || (mentions && RETIREMENT_PATTERN.test(msg));

  // 2. 403 ANYWHERE vetoes before every positive.
  if (numericCodes.has(403)) {
    // Rodada 5: a 403 is an account/permission answer, full stop — even a
    // plan-shaped code under it is never a suggestion.
    return { category: "account", reasonCode: "permission" };
  }

  // 3. Capability (wrong route/kind — says nothing about the model).
  if (numericCodes.has(405) || CAPABILITY_MISMATCH_PATTERN.test(msg)) {
    return { category: "capability", reasonCode: "capability" };
  }

  if (!local) {
    // 4. Structured plan evidence blocks removal even at 404: always a
    //    review suggestion, never an automatic action.
    if (hasPlanCode) return { category: "review", reasonCode: "possibly_not_in_plan" };

    // 5. Not-found probe class: HTTP 404 (raw, executor-parsed, or any
    //    captured/nested 404) or a structured discontinued code. Veto
    //    clean by construction above. Downstream, removal additionally
    //    requires absence from every account's live catalog.
    if (discontinuedField !== null || numericCodes.has(404)) {
      return {
        category: "not_found",
        reasonCode: discontinuedField !== null
          ? (STRUCTURED_DISCONTINUED_CODES.get(discontinuedField) || "model_not_found")
          : "model_not_found",
      };
    }

    // 6. Text-only suggestions: retirement wording naming the model, or
    //    entitlement wording naming the model — review, never action.
    if (discontinuedIsh) return { category: "review", reasonCode: "possibly_discontinued" };
    if (planIsh) return { category: "review", reasonCode: "possibly_not_in_plan" };
  }

  // 7. Everything else: report only, never act.
  return { category: "inconclusive", reasonCode: "unknown" };
}
