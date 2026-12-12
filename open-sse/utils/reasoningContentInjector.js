// Some thinking-mode providers (DeepSeek, Kimi, MiniMax, ...) require reasoning_content
// to be echoed back on assistant messages. Clients in OpenAI format don't send it,
// so we inject a non-empty placeholder to satisfy upstream validation.
// DeepSeek models on the openai-responses transport carry the same duty in
// Responses shape — a reasoning item in `input[]` instead of a
// reasoning_content field on messages (#3332).
import { PROVIDERS } from "../config/providers.js";
import { RESPONSES_ITEM } from "../translator/schema/blocks.js";
import { ROLE } from "../translator/schema/roles.js";

const PLACEHOLDER = " ";
// Non-empty AND non-whitespace (trim-based validators reject " "), mirroring the
// Claude thinking placeholder in translator/formats/claude.js. No
// encrypted_content is ever fabricated — that blob is issued by the upstream.
const RESPONSES_PLACEHOLDER = ".";

// Provider-level rules derive from registry transport.reasoningInject (single source)
const providerRuleFor = (provider) => PROVIDERS[provider]?.reasoningInject;

// Model-level rules: matched by predicate against model id
const MODEL_RULES = [
  { match: m => /^kimi-/i.test(m || ""), scope: "toolCalls" },
  { match: m => /deepseek/i.test(m || ""), scope: "all" }
];

const DEEPSEEK_V4_PRO = "deepseek-v4-pro";
const DEEPSEEK_V4_PRO_ALIASES = {
  [`${DEEPSEEK_V4_PRO}-max`]: {
    thinkingType: "enabled",
    reasoningEffort: "max"
  },
  [`${DEEPSEEK_V4_PRO}-none`]: {
    thinkingType: "disabled",
    reasoningEffort: null
  }
};

function shouldInject(message, scope) {
  if (message?.role !== "assistant") return false;
  const rc = message.reasoning_content;
  if (typeof rc === "string" && rc.length > 0) return false;
  if (scope === "toolCalls") return Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
  return true;
}

function applyRule(body, rule) {
  if (!rule || !body?.messages) return body;
  const messages = body.messages.map(m =>
    shouldInject(m, rule.scope) ? { ...m, reasoning_content: PLACEHOLDER } : m
  );
  return { ...body, messages };
}

const TOOL_CALL_ITEM_TYPES = new Set([RESPONSES_ITEM.FUNCTION_CALL, RESPONSES_ITEM.CUSTOM_TOOL_CALL]);
const TOOL_OUTPUT_ITEM_TYPES = new Set([RESPONSES_ITEM.FUNCTION_CALL_OUTPUT, RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT]);

// Mirrors the deepseek entry in MODEL_RULES (scope "all"). Responses input[]
// coverage is DeepSeek-only: no other reasoningInject provider serves a
// responses transport with this pass-back requirement, and the responses-only
// lanes (Zen muse-spark, opencode-go grok/gpt) strip reasoning items in their
// executors — injecting there would fight the sanitizer and add payloads
// those upstreams never asked for.
const isDeepSeekModelId = (model) => /deepseek/i.test(model || "");

const nonEmptyString = (v) => typeof v === "string" && v.length > 0;

// Responses items may omit `type` when they carry a role (Droid-style bare
// messages); mirror the translators' fallback.
function responsesItemType(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  if (item.type) return item.type;
  return item.role ? RESPONSES_ITEM.MESSAGE : null;
}

// A reasoning item covers the next assistant turn when it carries visible
// summary/content text or the encrypted continuity blob. An empty shell
// ({type:"reasoning", summary:[]}) covers nothing.
function reasoningItemCovers(item) {
  if (nonEmptyString(item?.encrypted_content)) return true;
  const parts = [
    ...(Array.isArray(item?.summary) ? item.summary : []),
    ...(Array.isArray(item?.content) ? item.content : []),
  ];
  return parts.some((p) => nonEmptyString(p?.text));
}

function itemCarriesReasoning(item) {
  return nonEmptyString(item?.reasoning_content) || nonEmptyString(item?.encrypted_content);
}

function buildReasoningPlaceholderItem() {
  return {
    type: RESPONSES_ITEM.REASONING,
    summary: [{ type: RESPONSES_ITEM.SUMMARY_TEXT, text: RESPONSES_PLACEHOLDER }],
  };
}

// Insert a placeholder reasoning item before every assistant turn in a
// Responses `input[]` that no earlier reasoning item covers. An assistant
// turn is one group — its message plus the consecutive tool calls that
// follow — so a Codex-shaped replay (reasoning, message, function_call,
// function_call_output) stays byte-identical and a bare tool loop gains
// exactly one placeholder, before the group. Items are never mutated or
// dropped; the original array is returned untouched when nothing is missing.
function applyRuleToInput(input) {
  const out = [];
  let pendingReasoning = false;
  let inAssistantGroup = false;
  let changed = false;

  for (const item of input) {
    const type = responsesItemType(item);

    if (type === RESPONSES_ITEM.REASONING) {
      out.push(item);
      if (reasoningItemCovers(item)) pendingReasoning = true;
      inAssistantGroup = false;
      continue;
    }

    const isAssistant = type === RESPONSES_ITEM.MESSAGE && item?.role === ROLE.ASSISTANT;
    const isToolCall = TOOL_CALL_ITEM_TYPES.has(type);
    if (isAssistant || isToolCall) {
      if (!inAssistantGroup) {
        if (!pendingReasoning && !itemCarriesReasoning(item)) {
          out.push(buildReasoningPlaceholderItem());
          changed = true;
        }
        pendingReasoning = false;
        inAssistantGroup = true;
      }
      out.push(item);
      continue;
    }

    out.push(item);
    inAssistantGroup = false;
    // A reasoning item only covers the assistant turn that follows it; any
    // other turn boundary spends it so a later turn still gets a placeholder.
    if (type === RESPONSES_ITEM.MESSAGE || TOOL_OUTPUT_ITEM_TYPES.has(type) || typeof item === "string") {
      pendingReasoning = false;
    }
  }

  return changed ? out : input;
}

function applyDeepSeekV4ProAlias({ provider, model, body }) {
  const alias = DEEPSEEK_V4_PRO_ALIASES[model];
  if (provider !== "deepseek" || !alias || !body) return body;

  const nextBody = {
    ...body,
    model: DEEPSEEK_V4_PRO,
    extra_body: {
      ...(body.extra_body || {}),
      thinking: {
        ...(body.extra_body?.thinking || {}),
        type: alias.thinkingType
      }
    }
  };

  if (alias.reasoningEffort) {
    nextBody.reasoning_effort = alias.reasoningEffort;
  } else {
    delete nextBody.reasoning_effort;
  }

  return nextBody;
}

export function injectReasoningContent({ provider, model, body }) {
  const providerRule = providerRuleFor(provider);
  const modelRule = MODEL_RULES.find(r => r.match(model));
  const rule = providerRule || modelRule;
  const nextBody = applyDeepSeekV4ProAlias({ provider, model, body });
  const withMessages = applyRule(nextBody, rule);
  if (!isDeepSeekModelId(model) || !Array.isArray(withMessages?.input)) return withMessages;
  const input = applyRuleToInput(withMessages.input);
  return input === withMessages.input ? withMessages : { ...withMessages, input };
}
