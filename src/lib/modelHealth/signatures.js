// Allowlisted structured signatures for AUTOMATIC model-health actions.
//
// Three audit rounds proved text/field-pattern guessing never converges:
// every round surfaced another provider error shape where a quota, limit
// or access failure sat next to "model not found" wording. The rule is now
// deny-by-default:
//
//   automatic remove/disable happens ONLY when
//   1. the provider is in this table,
//   2. the EXACT structured signature below matches, and
//   3. the whole-body veto in classify.js found nothing.
//
// Everything else that merely LOOKS discontinued / not-in-plan becomes a
// `review` entry for the user to decide (see classify.js). Signatures
// match on structured fields only (HTTP status, code, type, message) —
// never on substrings of free text.
//
// ctx fields are already normalized by classify.js where noted:
//   status: raw HTTP status (number|null), code/type: normalized snake_case
//   strings (or null), fields: every normalized structured field,
//   message/modelId: raw strings.

const DISCONTINUED = {
  // OpenAI-compatible shape: HTTP 404 with error.code "model_not_found".
  openai: ({ status, code }) => (status === 404 && code === "model_not_found" ? "model_not_found" : null),
  // Codex (Responses API) structured model_not_found with HTTP 404.
  codex: ({ status, code }) => (status === 404 && code === "model_not_found" ? "model_not_found" : null),
  // CommandCode carries a structured retired-model code in a field
  // (its executor derives status from message text, so status is not
  // part of the signature — veto statuses are already excluded upstream).
  commandcode: ({ fields }) => {
    if (fields.includes("model_deprecated")) return "model_deprecated";
    if (fields.includes("model_not_found")) return "model_not_found";
    return null;
  },
  // Anthropic: HTTP 404, error.type "not_found_error", and a message that
  // is exactly "model: <id>" naming the exact model under test.
  anthropic: ({ status, type, message, modelId }) => {
    if (status !== 404 || type !== "not_found_error" || !modelId) return null;
    const expected = `model: ${modelId}`.toLowerCase();
    return String(message || "").trim().toLowerCase() === expected ? "model_not_found" : null;
  },
};

// Structured plan codes that prove "this account's plan does not include
// the model" for the allowlisted providers. Matched on the code or type
// field only, after the whole-body veto found nothing.
const PLAN_CODES = new Set([
  "model_not_available_on_plan",
  "plan_not_supported",
  "not_available_on_plan",
  "model_not_in_plan",
  "plan_required",
  "subscription_required",
]);

const ALLOWLISTED = new Set([...Object.keys(DISCONTINUED)]);

export function isSignatureProvider(providerId) {
  return ALLOWLISTED.has(providerId);
}

/**
 * @returns {string|null} reasonCode when the provider's exact discontinued
 *   signature matches ctx, else null.
 */
export function matchDiscontinuedSignature(providerId, ctx) {
  const matcher = DISCONTINUED[providerId];
  if (!matcher) return null;
  try {
    return matcher(ctx) || null;
  } catch {
    return null;
  }
}

/**
 * @returns {boolean} true when an allowlisted provider carries a
 *   structured plan code (code or type field) proving not-in-plan.
 *   Callers must apply the whole-body veto first.
 */
export function matchPlanSignature(providerId, ctx) {
  if (!ALLOWLISTED.has(providerId)) return false;
  return PLAN_CODES.has(ctx.code) || PLAN_CODES.has(ctx.type);
}
