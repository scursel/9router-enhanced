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
      "gateway_no_credentials", "cooldown", "capacity", "refresh_failed", "untestable_kind",
      "unknown", "lease_lost"]) {
      expect(REASON_CODES).toContain(c);
    }
  });
});

describe("classifyProbeFailure table", () => {
  it.each([
    ["404 msg names model + does not exist", at({ status: 404, message: "The model `gpt-x-1` does not exist" }), "discontinued", "model_not_found"],
    ["bare 404 Not Found", at({ status: 404, message: "Not Found" }), "inconclusive", "unknown"],
    ["structured model_not_found code", at({ status: 400, code: "model_not_found", message: "whatever" }), "discontinued", "model_not_found"],
    ["code only inside message text", at({ status: 400, message: "error code model_not_found" }), "inconclusive", "unknown"],
    ["deprecated message naming model", at({ status: 400, message: "gpt-x-1 has been deprecated" }), "discontinued", "model_deprecated"],
    ["plan denial naming model (403)", at({ status: 403, message: "gpt-x-1 is not available on your current plan" }), "not_in_plan", "not_in_plan"],
    ["tier upgrade wording without model (403)", at({ status: 403, message: "Upgrade your tier to continue" }), "account", "permission"],
    ["generic forbidden (403)", at({ status: 403, message: "Forbidden" }), "account", "permission"],
    ["429 quota naming model", at({ status: 429, message: "quota exceeded for model gpt-x-1" }), "account", "rate_limited"],
    ["quota beats model-missing message", at({ status: 400, message: "You exceeded your current quota; gpt-x-1 does not exist on free tier" }), "account", "quota"],
    ["402 billing", at({ status: 402, message: "Payment required" }), "account", "billing"],
    ["401 auth", at({ status: 401, message: "invalid api key" }), "account", "auth"],
    ["503 transient even when message names model", at({ status: 503, message: "model gpt-x-1 not found upstream" }), "transient", "upstream_5xx"],
    ["capability wording", at({ status: 400, message: "This model does not support chat completions" }), "capability", "capability"],
    ["405 capability by status", at({ status: 405, message: "Method Not Allowed" }), "capability", "capability"],
    ["exact token: gpt-4 must not match gpt-4o", at({ modelId: "gpt-4", status: 404, message: "The model gpt-4o does not exist" }), "inconclusive", "unknown"],
    ["commandcode message-only never discontinued", at({ providerId: "commandcode", status: 404, message: "gpt-x-1 not found" }), "inconclusive", "unknown"],
    ["commandcode structured code still counts", at({ providerId: "commandcode", status: 400, code: "model_not_found", message: "x" }), "discontinued", "model_not_found"],
    ["codex message-only never discontinued", at({ providerId: "codex", status: 404, message: "gpt-x-1 not found" }), "inconclusive", "unknown"],
    ["status 0 timeout vocab", at({ status: 0, message: "The operation was aborted due to timeout" }), "transient", "timeout"],
    ["local errors never discontinued (structured code ignored)", at({ status: 404, code: "model_not_found", message: "The model gpt-x-1 does not exist", local: true }), "inconclusive", "unknown"],
    ["local 403 stays permission", at({ status: 403, message: "gpt-x-1 is not available on your current plan", local: true }), "account", "permission"],
    ["structured plan code", at({ status: 403, code: "model_not_available_on_plan", message: "denied" }), "not_in_plan", "not_in_plan"],
    ["structured plan code beats 403 permission", at({ status: 403, code: "plan_not_supported", message: "x" }), "not_in_plan", "not_in_plan"],
    ["entitlement pattern without model token → not not_in_plan", at({ status: 403, message: "This model is not available on your current plan" }), "account", "permission"],
    ["decommissioned code maps to model_deprecated", at({ status: 400, code: "model_decommissioned", message: "x" }), "discontinued", "model_deprecated"],
    ["retired message naming model", at({ status: 404, message: "gpt-x-1 was retired last month" }), "discontinued", "model_deprecated"],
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
    ["gpt-4 must not match gpt-4/mini", at({ modelId: "gpt-4", status: 404, message: "The model gpt-4/mini does not exist" }), "inconclusive", "unknown"],
    ["qualified id matches its own qualified mention", at({ modelId: "acme/gpt-x-1", status: 404, message: "The model acme/gpt-x-1 does not exist" }), "discontinued", "model_not_found"],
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
    ["plan code carried in type field → not_in_plan", at({ modelId: "alpha", status: 403, type: "model_not_available_on_plan", message: "denied" }), "not_in_plan", "not_in_plan"],
    ["camelCase modelNotFound code normalized → discontinued", at({ modelId: "alpha", status: 400, code: "modelNotFound", message: "x" }), "discontinued", "model_not_found"],
    ["upgrade wording naming exact model, no access words → not_in_plan", at({ modelId: "alpha", status: 403, message: "Model alpha requires an upgrade to a paid plan" }), "not_in_plan", "not_in_plan"],
  ])("%s", (_label, input, category, reasonCode) => {
    expect(classifyProbeFailure(input)).toEqual({ category, reasonCode });
  });
});

describe("real provider messages (from executor/test fixtures)", () => {
  it.each([
    ["OpenAI 404 with backticked id", at({ modelId: "gpt-9", status: 404, message: "The model `gpt-9` does not exist" }), "discontinued", "model_not_found"],
    ["Ollama 404 quoted id", at({ providerId: "ollama", modelId: "foo", status: 404, message: 'model "foo" not found' }), "discontinued", "model_not_found"],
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
