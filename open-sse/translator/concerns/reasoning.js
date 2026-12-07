import { ROLE } from "../schema/index.js";
import { FORMATS } from "../formats.js";
import { RESPONSES_COMMENTARY_HEADER, isResponsesCommentaryToReasoningEnvEnabled } from "../../config/runtimeConfig.js";
import { extractTextContent } from "../formats/gemini.js";

// Mistral chat content part type carrying reasoning (OpenAI-side, not a Claude block).
const MISTRAL_THINKING_PART = "thinking";

// Mistral emits thinking and text as content chunks instead of OpenAI fields.
export function normalizeMistralContent(message) {
  const parts = message?.content;
  if (!Array.isArray(parts) || !parts.length || parts.some(p => p?.type !== MISTRAL_THINKING_PART && p?.type !== "text")) return message;
  const reasoning = parts.filter(p => p.type === MISTRAL_THINKING_PART).map(p => extractTextContent(p.thinking)).join("");
  const text = parts.filter(p => p.type === "text").map(p => p.text || "").join("");
  return { ...message, content: text || null, ...(reasoning ? { reasoning_content: reasoning } : {}) };
}

// Build OpenAI delta carrying reasoning_content (optional leading assistant role)
export function reasoningDelta(text, withRole = false) {
  return withRole
    ? { role: ROLE.ASSISTANT, reasoning_content: text }
    : { reasoning_content: text };
}

// Lazily add the canonical OpenAI reasoning field when an upstream streams the
// vendor aliases instead: `reasoning` (string) and `reasoning_details[]`
// (OpenRouter-style lanes). Only ever ADDS the field — the aliases stay intact
// for clients that read them — and never touches a delta that already carries
// reasoning_content. Without this, OpenAI-shaped clients see no thinking at all:
// reasoningDelta()/the SSE→JSON aggregator/usage tracking all read
// reasoning_content.
export function liftReasoningAliases(delta) {
  if (!delta || typeof delta !== "object") return delta;
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content) return delta;
  const text = extractReasoningText(delta);
  return text ? { ...delta, reasoning_content: text } : delta;
}

// Extract reasoning text from a streamed OpenAI-compatible delta across vendor shapes:
//   - reasoning_content (GLM, Qwen, DeepSeek, Kimi, Step, Hunyuan)
//   - reasoning (some compat layers)
//   - reasoning_details[] (MiniMax reasoning_split=true): [{ text|content }]
// Returns concatenated reasoning string, or "" when none.
export function extractReasoningText(delta) {
  if (!delta || typeof delta !== "object") return "";
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content) return delta.reasoning_content;
  if (typeof delta.reasoning === "string" && delta.reasoning) return delta.reasoning;
  const details = delta.reasoning_details;
  if (Array.isArray(details)) {
    return details.map((d) => (typeof d === "string" ? d : d?.text || d?.content || "")).join("");
  }
  // Mistral streams thinking chunks inside content, separately from visible text.
  if (Array.isArray(delta.content)) {
    return delta.content.filter(part => part?.type === MISTRAL_THINKING_PART)
      .map(part => extractTextContent(part.thinking)).join("");
  }
  return "";
}

// OpenAI Responses API message phases whose text is mid-turn narration or
// scratchpad rather than the final user-visible answer (Harmony / Codex).
const RESPONSES_COMMENTARY_PHASES = new Set(["commentary", "analysis"]);

/**
 * Normalize a Responses API message `phase` field to lowercase, or null when absent/blank.
 */
export function normalizeResponsesPhase(phase) {
  if (typeof phase !== "string") return null;
  const normalized = phase.trim().toLowerCase();
  return normalized || null;
}

/**
 * Return true when a Responses API message phase represents mid-turn commentary or analysis.
 */
export function isResponsesCommentaryPhase(phase) {
  return RESPONSES_COMMENTARY_PHASES.has(normalizeResponsesPhase(phase));
}

function readHeaderCaseInsensitive(headers, name) {
  if (!headers) return "";
  const lower = name.toLowerCase();
  if (typeof headers.get === "function") {
    return String(headers.get(lower) ?? headers.get(name) ?? "");
  }
  if (typeof headers !== "object") return "";
  if (headers[lower] !== undefined) return String(headers[lower] || "");
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return String(v || "");
  }
  return "";
}

/**
 * Decide whether Responses API `phase: "commentary"` / `"analysis"` items should
 * be routed to `reasoning_content` for this request.
 *
 * Scoped strictly to OpenAI Chat Completions clients (`sourceFormat === FORMATS.OPENAI`),
 * never Claude `/v1/messages` or Claude CLI, and requires either:
 *   1. Explicit header opt-in/out (`x-9router-responses-commentary`),
 *   2. Recognized client with thinking-only recovery (Hermes Agent), or
 *   3. `RESPONSES_COMMENTARY_TO_REASONING` env opt-in (default off).
 */
export function shouldRouteResponsesCommentaryToReasoning({ sourceFormat, clientTool = null, headers = null } = {}) {
  if (sourceFormat !== FORMATS.OPENAI) return false;
  if (clientTool === "claude") return false;

  const ua = readHeaderCaseInsensitive(headers, "user-agent").toLowerCase();
  const xApp = readHeaderCaseInsensitive(headers, "x-app").toLowerCase();
  const isClaudeHeaders = ua.includes("claude-cli") || ua.includes("claude-code") || xApp === "cli";
  if (isClaudeHeaders) return false;

  const opt = readHeaderCaseInsensitive(headers, RESPONSES_COMMENTARY_HEADER).trim().toLowerCase();
  if (opt === "0" || opt === "false" || opt === "off" || opt === "no" || opt === "content") return false;
  if (opt === "1" || opt === "true" || opt === "on" || opt === "yes" || opt === "reasoning") return true;

  if (clientTool === "hermes") return true;

  if (!clientTool && headers) {
    const originator = readHeaderCaseInsensitive(headers, "originator").toLowerCase();
    const isCodexHeaders =
      ua.includes("codex-tui") ||
      ua.includes("codex-cli") ||
      ua.includes("codex_cli_rs") ||
      ua.includes("codex desktop") ||
      originator.startsWith("codex_");
    if (!isCodexHeaders) {
      const xTitle = readHeaderCaseInsensitive(headers, "x-title").toLowerCase();
      const referer = (readHeaderCaseInsensitive(headers, "http-referer") || readHeaderCaseInsensitive(headers, "referer")).toLowerCase();
      if (
        ua.includes("hermesagent") ||
        ua.includes("hermes-agent") ||
        xTitle.includes("hermes agent") ||
        referer.includes("hermes-agent.nousresearch.com")
      ) {
        return true;
      }
    }
  }

  return isResponsesCommentaryToReasoningEnvEnabled();
}
