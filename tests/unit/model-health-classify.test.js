// Task 3 — probe error classifier: pure, first-match-wins precedence.
// Status alone never yields discontinued/not_in_plan; structured evidence
// comes only from the code field; message evidence must name the model.

import { describe, it, expect } from "vitest";
import { classifyProbeFailure } from "@/lib/modelHealth/classify.js";
import { REASON_CODES } from "@/lib/modelHealth/constants.js";

const at = (over) => ({ providerId: "openai", modelId: "gpt-x-1", status: 400, code: null, type: null, statusField: null, reasons: [], message: "", ...over });

describe("REASON_CODES", () => {
  it("is frozen and contains the allowlist", () => {
    expect(Object.isFrozen(REASON_CODES)).toBe(true);
    for (const c of ["model_not_found", "model_deprecated", "not_in_plan", "quota", "rate_limited",
      "billing", "auth", "permission", "upstream_5xx", "timeout", "network", "capability",
      "gateway_no_credentials", "cooldown", "capacity", "refresh_failed", "untestable_kind", "possibly_discontinued", "possibly_not_in_plan",
      "unknown", "lease_lost"]) {
      expect(REASON_CODES).toContain(c);
    }
  });
});

describe("classifyProbeFailure table", () => {
  it.each([
    ["404 msg names model + does not exist (openai) → not-found probe class (catalog decides in verdict)", at({ status: 404, message: "The model `gpt-x-1` does not exist" }), "not_found", "model_not_found"],
    ["bare clean 404 → not-found probe class (catalog absence decides removal)", at({ status: 404, message: "Not Found" }), "not_found", "model_not_found"],
    ["structured model_not_found code at 400 → not-found probe class", at({ status: 400, code: "model_not_found", message: "whatever" }), "not_found", "model_not_found"],
    ["openai 404 + code model_not_found → not-found class", at({ status: 404, code: "model_not_found", message: "The model `gpt-x-1` does not exist" }), "not_found", "model_not_found"],
    ["code only inside message text", at({ status: 400, message: "error code model_not_found" }), "inconclusive", "unknown"],
    ["deprecated message naming model (text only) → review", at({ status: 400, message: "gpt-x-1 has been deprecated" }), "review", "possibly_discontinued"],
    ["plan denial naming model (403, text only) → permission, never flagged", at({ status: 403, message: "gpt-x-1 is not available on your current plan" }), "account", "permission"],
    ["plan denial naming model (400, text only) → review", at({ status: 400, message: "gpt-x-1 is not available on your current plan" }), "review", "possibly_not_in_plan"],
    ["tier upgrade wording without model (403)", at({ status: 403, message: "Upgrade your tier to continue" }), "account", "permission"],
    ["generic forbidden (403)", at({ status: 403, message: "Forbidden" }), "account", "permission"],
    ["429 quota naming model", at({ status: 429, message: "quota exceeded for model gpt-x-1" }), "account", "rate_limited"],
    ["quota beats model-missing message", at({ status: 400, message: "You exceeded your current quota; gpt-x-1 does not exist on free tier" }), "account", "quota"],
    ["402 billing", at({ status: 402, message: "Payment required" }), "account", "billing"],
    ["401 auth", at({ status: 401, message: "invalid api key" }), "account", "auth"],
    ["503 transient even when message names model", at({ status: 503, message: "model gpt-x-1 not found upstream" }), "transient", "upstream_5xx"],
    ["capability wording", at({ status: 400, message: "This model does not support chat completions" }), "capability", "capability"],
    ["405 capability by status", at({ status: 405, message: "Method Not Allowed" }), "capability", "capability"],
    ["404 naming another model (gpt-4o) → not-found class for the tested id (catalog decides)", at({ modelId: "gpt-4", status: 404, message: "The model gpt-4o does not exist" }), "not_found", "model_not_found"],
    ["commandcode 404 message-only → not-found class (catalog decides)", at({ providerId: "commandcode", status: 404, message: "gpt-x-1 not found" }), "not_found", "model_not_found"],
    ["commandcode structured code → not-found class", at({ providerId: "commandcode", status: 400, code: "model_not_found", message: "x" }), "not_found", "model_not_found"],
    ["codex 404 message-only → not-found class (catalog decides)", at({ providerId: "codex", status: 404, message: "gpt-x-1 not found" }), "not_found", "model_not_found"],
    ["status 0 timeout vocab", at({ status: 0, message: "The operation was aborted due to timeout" }), "transient", "timeout"],
    ["local errors never discontinued (structured code ignored)", at({ status: 404, code: "model_not_found", message: "The model gpt-x-1 does not exist", local: true }), "inconclusive", "unknown"],
    ["local 403 stays permission", at({ status: 403, message: "gpt-x-1 is not available on your current plan", local: true }), "account", "permission"],
    ["structured plan code (403) → permission, never flagged", at({ status: 403, code: "model_not_available_on_plan", message: "not available" }), "account", "permission"],
    ["structured plan code (400) → review possibly_not_in_plan", at({ status: 400, code: "plan_not_supported", message: "x" }), "review", "possibly_not_in_plan"],
    ["entitlement pattern without model token → not not_in_plan", at({ status: 403, message: "This model is not available on your current plan" }), "account", "permission"],
    ["decommissioned code at 400 → not-found class (model_deprecated)", at({ status: 400, code: "model_decommissioned", message: "x" }), "not_found", "model_deprecated"],
    ["retired message at 404 naming model → not-found class", at({ status: 404, message: "gpt-x-1 was retired last month" }), "not_found", "model_not_found"],
    // Audit repros: structured account/transient codes must veto even when
    // the message also carries retirement wording naming the model.
    ["400 insufficient_quota code + not found message → account veto", at({ status: 400, code: "insufficient_quota", message: "Model gpt-x-1 not found" }), "account", "quota"],
    ["404 no capacity + deployment not found → account veto", at({ status: 404, message: "No capacity for gpt-x-1, deployment not found" }), "account", "capacity"],
    ["408 request timeout + not found → transient", at({ status: 408, message: "Model gpt-x-1 not found" }), "transient", "timeout"],
    ["403 model_not_found code + Forbidden → account, never discontinued", at({ status: 403, code: "model_not_found", message: "Forbidden" }), "account", "permission"],
    ["404 missing-or-no-access ambiguity → access veto, never destructive", at({ status: 404, message: "Model gpt-x-1 not found or no access" }), "account", "permission"],
    ["rate_limited structured code vetoes discontinued message", at({ status: 400, code: "rate_limited", message: "gpt-x-1 does not exist" }), "account", "rate_limited"],
    ["overloaded structured code vetoes discontinued message", at({ status: 400, code: "overloaded", message: "gpt-x-1 does not exist" }), "transient", "upstream_5xx"],
    ["billing structured code vetoes discontinued message", at({ status: 400, code: "insufficient_balance", message: "gpt-x-1 does not exist" }), "account", "billing"],
    // Slash-qualified exact-token tightening.
    ["404 naming gpt-4/mini → not-found class for gpt-4 (catalog decides)", at({ modelId: "gpt-4", status: 404, message: "The model gpt-4/mini does not exist" }), "not_found", "model_not_found"],
    ["qualified id at 404 → not-found class", at({ modelId: "acme/gpt-x-1", status: 404, message: "The model acme/gpt-x-1 does not exist" }), "not_found", "model_not_found"],
    // Deny-by-default round: EVERY structured field vetoes (code, type,
    // status string, details[].reason) and veto beats discontinued/plan
    // codes. Access wording alone is never plan evidence.
    ["type insufficient_quota + code model_not_found → quota veto beats discontinued", at({ modelId: "alpha", status: 400, code: "model_not_found", type: "insufficient_quota", message: "Model alpha not found" }), "account", "quota"],
    ["403 model_not_found code + access message → permission veto, never discontinued", at({ modelId: "alpha", status: 403, code: "model_not_found", message: "You do not have access to model alpha" }), "account", "permission"],
    ["invalid_token code + retirement message → auth veto", at({ modelId: "alpha", status: 400, code: "invalid_token", message: "The model alpha does not exist" }), "account", "auth"],
    ["rateLimitExceeded reason (camelCase) + retirement message → rate veto", at({ modelId: "alpha", status: 404, reasons: ["rateLimitExceeded"], message: "The model alpha does not exist" }), "account", "rate_limited"],
    ["UNAVAILABLE status field + missing wording → transient veto", at({ modelId: "alpha", status: 404, statusField: "UNAVAILABLE", message: "The model alpha does not exist" }), "transient", "upstream_5xx"],
    ["Capacity exhausted + missing wording → capacity veto", at({ modelId: "alpha", status: 404, message: "Capacity exhausted. The model alpha does not exist." }), "account", "capacity"],
    ["Credit balance too low + missing wording → billing veto", at({ modelId: "alpha", status: 400, message: "Credit balance too low. The model alpha does not exist." }), "account", "billing"],
    ["404 does-not-exist-or-no-access → access veto, never destructive", at({ modelId: "alpha", status: 404, message: "The model alpha does not exist or you do not have access to it." }), "account", "permission"],
    ["you do not have access alone (403) → permission, NOT not_in_plan", at({ modelId: "alpha", status: 403, message: "You do not have access to model alpha" }), "account", "permission"],
    ["PERMISSION_DENIED status field + model_not_found code → permission veto", at({ modelId: "alpha", status: 403, code: "model_not_found", statusField: "PERMISSION_DENIED", message: "x" }), "account", "permission"],
    ["RESOURCE_EXHAUSTED reason + retirement message → quota veto", at({ modelId: "alpha", status: 429, reasons: ["RESOURCE_EXHAUSTED"], message: "The model alpha does not exist" }), "account", "quota"],
    ["plan code + insufficient_quota type → veto beats plan code", at({ modelId: "alpha", status: 403, code: "model_not_available_on_plan", type: "insufficient_quota", message: "denied" }), "account", "quota"],
    ["plan message naming model but with access wording → permission veto", at({ modelId: "alpha", status: 403, message: "You do not have access to model alpha; upgrade your plan to continue" }), "account", "permission"],
    ["invalid_token as type + retirement message → auth veto", at({ modelId: "alpha", status: 401, type: "invalid_token", message: "The model alpha does not exist" }), "account", "auth"],
    // Positives that must still act (no veto anywhere).
    ["plan code carried in type field (400) → review, never disable", at({ modelId: "alpha", status: 400, type: "model_not_available_on_plan", message: "not available" }), "review", "possibly_not_in_plan"],
    // Allowlist signatures (positive) and whole-body veto (audit round 3).
    ["codex 404 + code model_not_found → not-found class", at({ providerId: "codex", modelId: "alpha", status: 404, code: "model_not_found", message: "x" }), "not_found", "model_not_found"],
    ["codex code at 400 → not-found class", at({ providerId: "codex", modelId: "alpha", status: 400, code: "model_not_found", message: "x" }), "not_found", "model_not_found"],
    ["commandcode code model_deprecated → not-found class", at({ providerId: "commandcode", modelId: "alpha", status: 400, code: "model_deprecated", message: "x" }), "not_found", "model_deprecated"],
    ["commandcode numeric code 429 in field + type model_not_found → rate veto", at({ providerId: "commandcode", modelId: "alpha", status: 400, code: "429", type: "model_not_found", message: "x" }), "account", "rate_limited"],
    ["commandcode parsedStatus 429 (HTTP 400) → rate veto", at({ providerId: "commandcode", modelId: "alpha", status: 400, parsedStatus: 429, code: "model_not_found", message: "x" }), "account", "rate_limited"],
    ["anthropic 404 not_found_error → not-found class (catalog separates retired vs org-unavailable)", at({ providerId: "anthropic", modelId: "alpha", status: 404, type: "not_found_error", message: "model: alpha" }), "not_found", "model_not_found"],
    ["anthropic 404 naming another model → not-found class (catalog decides)", at({ providerId: "anthropic", modelId: "alpha", status: 404, type: "not_found_error", message: "model: beta" }), "not_found", "model_not_found"],
    ["anthropic 404 without exact shape → not-found class", at({ providerId: "anthropic", modelId: "alpha", status: 404, type: "not_found_error", message: "The model alpha was not found" }), "not_found", "model_not_found"],
    ["github perfect model_not_found → not-found class (any provider; catalog decides)", at({ providerId: "github", modelId: "alpha", status: 404, code: "model_not_found", message: "The model alpha does not exist" }), "not_found", "model_not_found"],
    ["github structured plan code (403) → permission, never flagged", at({ providerId: "github", modelId: "alpha", status: 403, code: "model_not_available_on_plan", message: "x" }), "account", "permission"],
    ["whole-body veto: metadata.raw insufficient_quota beats openai signature", at({ modelId: "alpha", status: 404, code: "model_not_found", message: "The model alpha does not exist", rawBody: JSON.stringify({ error: { code: "model_not_found", message: "The model alpha does not exist", metadata: { raw: { error: { code: "insufficient_quota" } } } } }) }), "account", "quota"],
    ["whole-body veto: nested numeric code 429 in details beats signature", at({ modelId: "alpha", status: 404, code: "model_not_found", message: "x", rawBody: JSON.stringify({ error: { code: "model_not_found", details: [{ code: 429 }] } }) }), "account", "rate_limited"],
    ["whole-body veto: rate limit only in rawBody details reason beats signature", at({ modelId: "alpha", status: 404, code: "model_not_found", message: "x", rawBody: JSON.stringify({ error: { code: "model_not_found", details: [{ reason: "RATE_LIMIT_EXCEEDED" }] } }) }), "account", "rate_limited"],
    ["bare upgrade SDK message naming model → inconclusive (no bare-upgrade rule)", at({ modelId: "alpha", status: 400, message: "Upgrade your SDK to use model alpha!" }), "inconclusive", "unknown"],
    ["opencode monthly usage limit + upgrade (403) → quota veto, never plan", at({ modelId: "alpha", status: 403, message: "Monthly usage limit reached for alpha, upgrade to continue" }), "account", "quota"],
    ["github exhausted premium requests wording → quota veto", at({ providerId: "github", modelId: "alpha", status: 403, message: "You have exhausted your premium requests for alpha" }), "account", "quota"],
    ["try again later + missing wording → transient veto", at({ modelId: "alpha", status: 404, message: "The model alpha does not exist. Please try again later." }), "transient", "upstream_5xx"],
    ["NO_CAPACITY status field + missing wording → capacity veto", at({ modelId: "alpha", status: 404, statusField: "NO_CAPACITY", message: "The model alpha does not exist" }), "account", "capacity"],
    ["add credits wording + missing wording → billing veto", at({ modelId: "alpha", status: 400, message: "Please add credits. The model alpha does not exist." }), "account", "billing"],
    ["Kiro USER_REQUEST_RATE_EXCEEDED reason + missing wording → rate veto", at({ providerId: "kiro", modelId: "alpha", status: 400, reasons: ["USER_REQUEST_RATE_EXCEEDED"], message: "The model alpha does not exist" }), "account", "rate_limited"],
    ["Google UNAUTHENTICATED status field + missing wording → auth veto", at({ providerId: "gemini", modelId: "alpha", status: 404, statusField: "UNAUTHENTICATED", message: "The model alpha does not exist" }), "account", "auth"],
    ["codex usage_limit_reached type + model_not_found code → veto beats signature", at({ providerId: "codex", modelId: "alpha", status: 404, code: "model_not_found", type: "usage_limit_reached", message: "x" }), "account", "quota"],
    ["camelCase modelNotFound code normalized → not-found class at 400", at({ modelId: "alpha", status: 400, code: "modelNotFound", message: "x" }), "not_found", "model_not_found"],
    ["upgrade-to-paid wording naming exact model (400) → review", at({ modelId: "alpha", status: 400, message: "Model alpha requires an upgrade to a paid plan" }), "review", "possibly_not_in_plan"],
    // Rodada 5 audit (Codex round 6): account-shaped and nested-limit errors.
    ["403 model_not_in_plan code → permission, never flagged", at({ modelId: "alpha", status: 403, code: "model_not_in_plan", message: "x" }), "account", "permission"],
    ["404 Account not found → account, never discontinued", at({ modelId: "alpha", status: 404, message: "Account not found" }), "account", "auth"],
    ["404 Invalid credentials → account, never discontinued", at({ modelId: "alpha", status: 404, message: "Invalid credentials" }), "account", "auth"],
    ["400 model_not_found + serialized nested quoted status 429 → rate limited", at({ modelId: "alpha", status: 400, code: "model_not_found", message: "Model alpha not found", rawBody: JSON.stringify({ error: { code: "model_not_found", metadata: { raw: JSON.stringify({ status: "429" }) } } }) }), "account", "rate_limited"],
    // Subagent audit: more account/transient shapes that must never be flagged.
    ["404 Token not found → account", at({ modelId: "alpha", status: 404, message: "Token not found" }), "account", "auth"],
    ["404 Invalid key → account", at({ modelId: "alpha", status: 404, message: "Invalid key" }), "account", "auth"],
    ["404 subscription expired → account", at({ modelId: "alpha", status: 404, message: "Your subscription expired" }), "account", "auth"],
    ["404 free trial ended → account", at({ modelId: "alpha", status: 404, message: "Free trial ended" }), "account", "auth"],
    ["404 ran out of free messages → quota", at({ modelId: "alpha", status: 404, message: "You have run out of free messages for alpha" }), "account", "quota"],
    ["404 server busy → transient", at({ modelId: "alpha", status: 404, message: "server busy" }), "transient", "upstream_5xx"],
    ["404 maintenance → transient", at({ modelId: "alpha", status: 404, message: "Down for maintenance" }), "transient", "upstream_5xx"],
    ["error_code 429 key → rate limited", at({ modelId: "alpha", status: 400, type: "model_not_found", message: "x", rawBody: JSON.stringify({ type: "model_not_found", error_code: 429 }) }), "account", "rate_limited"],
    ["errorCode 429 key → rate limited", at({ modelId: "alpha", status: 404, message: "x", rawBody: JSON.stringify({ errorCode: 429 }) }), "account", "rate_limited"],
    ["python-repr status 429 → rate limited", at({ modelId: "alpha", status: 404, message: "x", rawBody: "{'status': 429, 'detail': 'model alpha not found'}" }), "account", "rate_limited"],
    ["HTTP 403 only in message text → permission", at({ modelId: "alpha", status: 404, message: "upstream returned HTTP 403 for alpha" }), "account", "permission"],
    ["Google 'Requested entity was not found.' → account", at({ modelId: "alpha", status: 404, message: "Requested entity was not found." }), "account", "auth"],
    ["Cloudflare HTML 404 page → transient", at({ modelId: "alpha", status: 404, message: "Not Found", rawBody: "<!DOCTYPE html><html><head><title>404</title></head><body>cloudflare</body></html>" }), "transient", "network"],
    // Second subagent audit: free-text numbers only veto, never create a 404.
    ["'code=404' in free text at 400 → inconclusive", at({ modelId: "alpha", status: 400, message: "Bad request (code=404)", rawBody: "Bad request (code=404)" }), "inconclusive", "unknown"],
    ["'HTTP/1.1 404' in free text at 400 → inconclusive", at({ modelId: "alpha", status: 400, message: "HTTP/1.1 404 Not Found", rawBody: "HTTP/1.1 404 Not Found" }), "inconclusive", "unknown"],
    ["'decode: 404' → inconclusive (no key boundary match)", at({ modelId: "alpha", status: 400, message: "decode: 404 bytes", rawBody: "decode: 404 bytes" }), "inconclusive", "unknown"],
    ["model id http404-lite → inconclusive", at({ modelId: "alpha", status: 400, message: "model http404-lite bad", rawBody: "model http404-lite bad" }), "inconclusive", "unknown"],
    ["vendor code 1500 is not a 5xx", at({ modelId: "alpha", status: 400, message: "Invalid model: alpha", rawBody: JSON.stringify({ message: "Invalid model: alpha", code: "1500" }) }), "inconclusive", "unknown"],
    ["non-JSON body with escaped quoted status 429 → rate limited", at({ modelId: "alpha", status: 400, code: "model_not_found", message: "Model alpha not found", rawBody: 'upstream said {\\"status\\": \\"429\\"}' }), "account", "rate_limited"],
    // Audit round 4: 403 anywhere (status, numeric code, nested details)
    // vetoes BEFORE any not-found/plan positive; nested textual vetoes
    ["serialized status_code 429 inside metadata.raw string \u2192 rate veto", at({ modelId: "alpha", status: 404, code: "model_not_found", message: "x", rawBody: JSON.stringify({ error: { code: "model_not_found", metadata: { raw: '{"status_code": 429}' } } }) }), "account", "rate_limited"],
    ["commandcode HTTP400 numeric code 403 + type model_not_found → permission, never not-found", at({ providerId: "commandcode", modelId: "alpha", status: 400, code: "403", type: "model_not_found", message: "Model alpha not found" }), "account", "permission"],
    ["openai 404 model_not_found + details status 403 → permission veto", at({ modelId: "alpha", status: 404, code: "model_not_found", message: "x", rawBody: JSON.stringify({ error: { code: "model_not_found", details: [{ status: 403 }] } }) }), "account", "permission"],
    ["403 subscription_required + expired token in body → auth veto beats plan review", at({ modelId: "alpha", status: 403, code: "subscription_required", message: "Model alpha not available", rawBody: JSON.stringify({ error: { code: "subscription_required", message: "Your token has expired" } }) }), "account", "auth"],
    ["token-has-expired wording + model_not_found code → auth veto", at({ modelId: "alpha", status: 400, code: "model_not_found", message: "Your token has expired. Model alpha does not exist." }), "account", "auth"],
    ["not-authorized nested evidence + 404 model_not_found → auth veto", at({ modelId: "alpha", status: 404, code: "model_not_found", message: "x", rawBody: JSON.stringify({ error: { code: "model_not_found", details: [{ message: "You are not authorized for this organization" }] } }) }), "account", "auth"],
    ["404 with structured plan code → review possibly_not_in_plan (plan evidence blocks removal)", at({ modelId: "alpha", status: 404, code: "model_not_available_on_plan", message: "x" }), "review", "possibly_not_in_plan"],
  ])("%s", (_label, input, category, reasonCode) => {
    expect(classifyProbeFailure(input)).toEqual({ category, reasonCode });
  });
});

describe("real provider messages (from executor/test fixtures)", () => {
  it.each([
    ["OpenAI 404 with backticked id (message only) → not-found class", at({ modelId: "gpt-9", status: 404, message: "The model `gpt-9` does not exist" }), "not_found", "model_not_found"],
    ["Ollama 404 quoted id → not-found class", at({ providerId: "ollama", modelId: "foo", status: 404, message: 'model "foo" not found' }), "not_found", "model_not_found"],
    ["OpenAI quota text (400)", at({ status: 400, message: "You exceeded your current quota, please check your plan and billing details" }), "account", "quota"],
    ["rate limit text (429)", at({ status: 429, message: "Rate limit reached for requests" }), "account", "rate_limited"],
    ["Anthropic overloaded (529)", at({ providerId: "anthropic", status: 529, message: "Overloaded" }), "transient", "upstream_5xx"],
    ["fetch failure ECONNRESET (status 0)", at({ status: 0, message: "[FETCH_FAILED]: fetch failed (cause: ECONNRESET: socket hang up)" }), "transient", "network"],
    ["no_available_channel code is not structured evidence", at({ status: 503, code: "no_available_channel", message: "The model x-free cannot be served at the moment" }), "transient", "upstream_5xx"],
    ["insufficient balance text", at({ status: 400, message: "credit insufficient balance: balance=47 required=56" }), "account", "billing"],
    ["suspended account text", at({ status: 403, message: "Account suspended: please contact support" }), "account", "auth"],
  ])("%s", (_label, input, category, reasonCode) => {
    expect(classifyProbeFailure(input)).toEqual({ category, reasonCode });
  });
});
