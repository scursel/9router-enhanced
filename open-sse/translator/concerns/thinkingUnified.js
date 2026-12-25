// Unified thinking normalization: extract client intent → apply provider-native format.
// Config-driven: thinking format/limits come from capabilities.js + registry transport,
// never hardcoded per-model here. See .docs/thinking/plan.md MATRIX VI-A.

import { getCapabilitiesForModel, SUBQ_SAVANT_MODELS } from "../../providers/capabilities.js";
import { getThinkingLevels, isOpenAIOSeriesModel, OPENAI_O_SERIES_LEVELS } from "../../providers/thinkingLevels.js";
import { CODEX_PERSISTENT } from "../../providers/registry/codex.js";
import { PROVIDERS } from "../../providers/index.js";
import { CLAUDE_MIN_BUDGET_TOKENS, LEVEL_TO_BUDGET, budgetToLevel, effortToBudget, effortToThinkingLevel } from "./thinking.js";

// Map a target wire-format to its native thinking format (when capability has none).
const FORMAT_TO_NATIVE = {
  openai: "openai",
  "openai-responses": "openai",
  "openai-response": "openai",
  codex: "openai",
  claude: "claude-budget",
  gemini: "gemini-budget",
  "gemini-cli": "gemini-budget",
  vertex: "gemini-budget",
  antigravity: "gemini-budget",
  kiro: "kiro",
  commandcode: "commandcode",
};

// Strip a trailing thinking suffix "model(value)" → "model" (no-op when absent).
export function stripThinkingSuffix(model) {
  if (typeof model !== "string") return model;
  const m = model.match(/^(.*)\([^()]+\)\s*$/);
  return m ? m[1].trim() : model;
}

// Parse model-name suffix "model(value)" → { cleanModel, override }.
// value: level name (high) | number (8192) | auto | none. null override when absent.
export function parseSuffix(model) {
  if (typeof model !== "string") return { cleanModel: model, override: null };
  const m = model.match(/^(.*)\(([^()]+)\)\s*$/);
  if (!m) return { cleanModel: model, override: null };
  const cleanModel = m[1].trim();
  const raw = m[2].trim().toLowerCase();
  if (raw === "none" || raw === "off") return { cleanModel, override: { mode: "none" } };
  if (raw === "auto") return { cleanModel, override: { mode: "auto" } };
  if (raw === "ultra" || raw === CODEX_PERSISTENT.level) return { cleanModel, override: { mode: "level", level: raw } };
  if (/^\d+$/.test(raw)) return { cleanModel, override: { mode: "budget", budget: Number(raw) } };
  if (LEVEL_TO_BUDGET[raw] !== undefined) return { cleanModel, override: { mode: "level", level: raw } };
  return { cleanModel, override: null };
}

// Extract unified thinking intent from a request body (post-translation, mixed shapes).
// Returns { mode, budget?, level? } or null when no thinking intent present.
export function extractThinking(body) {
  if (!body || typeof body !== "object") return null;

  // Claude output_config.effort (explicit) — priority over adaptive thinking
  const oc = body.output_config?.effort;
  if (typeof oc === "string" && oc) {
    const e = oc.toLowerCase();
    if (e === "none" || e === "off") return { mode: "none" };
    if (e === "auto") return { mode: "auto" };
    return { mode: "level", level: e };
  }

  // OpenAI chat / Responses shape — check effort first (zai sends both thinking object and reasoning.effort)
  const effort = body.reasoning_effort ?? (typeof body.reasoning === "object" ? body.reasoning?.effort : null);
  if (typeof effort === "string" && effort) {
    const e = effort.toLowerCase();
    if (e === "none" || e === "off") return { mode: "none" };
    if (e === "auto") return { mode: "auto" };
    return { mode: "level", level: e };
  }

  // Claude shape
  const t = body.thinking;
  if (t && typeof t === "object") {
    if (t.type === "disabled") return { mode: "none" };
    if (t.type === "adaptive" || t.type === "enabled") {
      const budget = Number(t.budget_tokens);
      if (Number.isFinite(budget) && budget > 0) return { mode: "budget", budget };
      return { mode: "auto" };
    }
  }

  // Gemini shape (top-level, generationConfig, or request envelope)
  const tc = body.thinkingConfig || body.generationConfig?.thinkingConfig || body.request?.generationConfig?.thinkingConfig;
  if (tc && typeof tc === "object") {
    if (typeof tc.thinkingLevel === "string") return { mode: "level", level: tc.thinkingLevel.toLowerCase() };
    const tb = Number(tc.thinkingBudget);
    if (Number.isFinite(tb)) {
      if (tb === 0) return { mode: "none" };
      if (tb < 0) return { mode: "auto" };
      return { mode: "budget", budget: tb };
    }
  }

  // Qwen shape
  if (body.enable_thinking === false) return { mode: "none" };
  if (body.enable_thinking === true) {
    const tb = Number(body.thinking_budget);
    if (Number.isFinite(tb) && tb > 0) return { mode: "budget", budget: tb };
    return { mode: "auto" };
  }

  return null;
}

// Strict allowlist of OpenAI Responses API `reasoning` subfields.
// OpenRouter-style keys (`enabled`, `exclude`, `max_tokens`, etc.) are rejected
// with HTTP 400 by strict /responses upstreams (openai-compatible-*, Meta/Muse,
// OpenCode Go) and must never survive capture/preservation.
const RESPONSES_REASONING_KEYS = ["effort", "summary", "generate_summary"];

export function pickResponsesReasoning(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const picked = {};
  for (const key of RESPONSES_REASONING_KEYS) {
    if (obj[key] !== undefined) picked[key] = obj[key];
  }
  return Object.keys(picked).length > 0 ? picked : null;
}

// Capture thinking intent from a body before format translation strips it.
// Besides the effort, records whether an OpenAI-shaped client wants the thinking
// text itself: Claude returns it only with thinking.display "summarized", a field
// OpenAI has no equivalent for, so the intent cannot survive translation on its own.
export function captureThinking(body) {
  const cfg = extractThinking(body);
  if (!cfg) return null;
  const prevReasoning = pickResponsesReasoning(body?.reasoning);
  if (cfg.mode === "none") {
    return prevReasoning ? { ...cfg, reasoning: prevReasoning } : cfg;
  }
  const display = openAIThinkingDisplay(body);
  return {
    ...cfg,
    ...(display ? { display } : {}),
    ...(prevReasoning ? { reasoning: prevReasoning } : {}),
  };
}

function openAIThinkingDisplay(body) {
  // Responses API: reasoning.summary is the explicit request for reasoning text.
  if (body.reasoning && typeof body.reasoning === "object") {
    const summary = body.reasoning.summary;
    return typeof summary === "string" && summary && summary !== "none" ? "summarized" : undefined;
  }
  // Chat Completions has no summary knob. A client setting reasoning_effort is
  // asking for reasoning, and reasoning_content is how it would receive it.
  if (typeof body.reasoning_effort === "string") return "summarized";
  return undefined;
}

const NATIVE_ONLY_FORMATS = new Set(["gemini-level", "gemini-budget", "claude-budget", "claude-adaptive", "kiro"]);

// Self-hosted gateways (vLLM/SGLang) validate thinking.budget_tokens; first-party
// DeepSeek ignores it. Only dynamic compat nodes opt into the passthrough.
const isOpenAICompatibleNode = (provider) => String(provider || "").startsWith("openai-compatible-");

function resolveFormat(targetFormat, model, provider) {
  if (targetFormat === "commandcode") return "commandcode";
  // A multi-endpoint provider can declare, per transports[] entry, the thinking shape that
  // endpoint accepts. It wins over the model's thinkingFormat, which describes the Chat wire:
  // strict /responses upstreams (Meta, OpenCode Go) reject Chat-shaped reasoning_effort /
  // thinking:{type} and need reasoning:{effort,summary} instead.
  const transportFmt = provider
    ? PROVIDERS[provider]?.transports?.find((t) => t.format === targetFormat)?.thinkingFormat
    : null;
  if (transportFmt) return transportFmt;
  // Dynamic openai-compatible-* nodes are absent from static PROVIDERS[], so they
  // cannot declare transports[].thinkingFormat. When targeting the Responses wire
  // (apiType: "responses"), DefaultExecutor sends the body directly to /responses
  // without Codex's reasoning_effort -> reasoning rewrite, so always emit the
  // nested Responses shape rather than top-level reasoning_effort or Chat vendor fields.
  if (targetFormat === "openai-responses" && isOpenAICompatibleNode(provider)) {
    return "openai-responses";
  }
  const providerFmt = provider ? PROVIDERS[provider]?.thinkingFormat : null;
  if (providerFmt) return providerFmt;
  const caps = getCapabilitiesForModel(provider, model);
  if (targetFormat === "antigravity") {
    if (caps.thinkingFormat === "claude-adaptive") return "gemini-level";
    if (caps.thinkingFormat === "claude-budget") return "gemini-budget";
  }
  const isOpenAIWire = targetFormat === "openai" || targetFormat === "openai-responses";
  if (caps.thinkingFormat && !(isOpenAIWire && NATIVE_ONLY_FORMATS.has(caps.thinkingFormat))) {
    return caps.thinkingFormat;
  }
  return FORMAT_TO_NATIVE[targetFormat] || "openai";
}

// Convert unified config to a budget number (for budget-based formats).
function toBudget(cfg, range) {
  let budget;
  if (cfg.mode === "budget") budget = cfg.budget;
  else if (cfg.mode === "level") budget = effortToBudget(cfg.level);
  else if (cfg.mode === "auto") return -1;
  if (!Number.isFinite(budget)) return undefined;
  if (range) {
    if (range.min != null && budget < range.min) budget = range.min;
    if (range.max != null && budget > range.max) budget = range.max;
  }
  return budget;
}

// Convert unified config to a discrete level string.
function toLevel(cfg) {
  if (cfg.mode === "level") return cfg.level;
  if (cfg.mode === "budget") return budgetToLevel(cfg.budget) || "medium";
  if (cfg.mode === "auto") return "auto";
  return null;
}

// Effort scale used to clamp an out-of-range level onto the nearest supported one.
const OPENAI_EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

// Clamp an effort level onto the nearest supported one in `allowed`.
// Positive efforts never clamp down to "none" (which would silently disable thinking);
// ties prefer the higher tier to match z.ai / DeepSeek mapping (medium→high, xhigh→max).
// Returns null when `allowed` carries no OpenAI effort names.
function clampToSupportedLevel(level, allowed) {
  if (!allowed?.length) return null;
  if (allowed.includes(level)) return level;
  const pool = level !== "none" ? allowed.filter((l) => l !== "none") : allowed;
  const candidates = pool.length ? pool : allowed;
  const ranked = candidates
    .map((l) => ({ l, r: OPENAI_EFFORT_ORDER.indexOf(l) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r);
  if (!ranked.length) return null;
  const rank = OPENAI_EFFORT_ORDER.indexOf(level);
  if (rank < 0) return ranked[0].l;
  if (rank < ranked[0].r) return ranked[0].l;
  if (rank > ranked[ranked.length - 1].r) return ranked[ranked.length - 1].l;
  return ranked.reduce((best, x) => (Math.abs(x.r - rank) <= Math.abs(best.r - rank) ? x : best)).l;
}

// OpenAI o-series (o1/o3/o4) only take low|medium|high: clamp every other level onto the
// nearest supported one ("none"/"minimal" → floor, "xhigh"/"max"/"ultra" → ceiling).
function clampOSeriesLevel(level, supportedLevels) {
  const allowed = supportedLevels?.length
    ? supportedLevels.filter((l) => OPENAI_O_SERIES_LEVELS.includes(l))
    : OPENAI_O_SERIES_LEVELS;
  return clampToSupportedLevel(level, allowed.length ? allowed : OPENAI_O_SERIES_LEVELS) || OPENAI_O_SERIES_LEVELS[0];
}

function normalizeOpenAILevel(level, supportedLevels, oSeries = false, strictLevels = false) {
  if (oSeries) return clampOSeriesLevel(level, supportedLevels);
  if (strictLevels) {
    const clamped = clampToSupportedLevel(level, supportedLevels);
    if (clamped) return clamped;
  }
  if (level !== "max" && level !== "ultra") return level;
  if (supportedLevels?.includes(level)) return level;
  if (level === "ultra" && supportedLevels?.includes("max")) return "max";
  return "xhigh";
}

function toGeminiThinkingLevel(cfg, supportedLevels) {
  const raw = (cfg.mode === "auto" ? "high" : (toLevel(cfg) || "high")).toLowerCase();
  const level = raw === "ultra" ? "max" : raw;
  if (supportedLevels?.length) {
    if (supportedLevels.includes(level)) return level;
    if (level === "max" && supportedLevels.includes("xhigh")) return "xhigh";
    if ((level === "max" || level === "xhigh") && supportedLevels.includes("high")) return "high";
  }
  return effortToThinkingLevel(level);
}

function toKimiReasoningEffort(cfg) {
  const level = toLevel(cfg);
  if (level === "auto") return "high";
  if (level === "minimal") return "low";
  if (level === "xhigh") return "max";
  if (["low", "medium", "high", "max"].includes(level)) return level;
  return null;
}

const GEMINI_LEVEL_OUTPUT_FLOOR = {
  minimal: 4096,
  low: 8192,
  medium: 16384,
  high: 65535,
};

function geminiBudgetOutputFloor(budget) {
  if (budget === -1) return 32768;
  if (!Number.isFinite(budget)) return 32768;
  if (budget <= 1024) return 8192;
  if (budget <= 8192) return 16384;
  if (budget <= 24576) return 32768;
  return 65535;
}

function geminiLevelOutputFloor(level) {
  return GEMINI_LEVEL_OUTPUT_FLOOR[level] || GEMINI_LEVEL_OUTPUT_FLOOR.high;
}

// Gemini nests thinkingConfig under generationConfig. gemini-cli / antigravity wrap
// the whole request in a { request: { generationConfig } } envelope — target the
// envelope's generationConfig when present, else the top-level one.
function getGeminiGenerationConfig(body) {
  if (body.request && typeof body.request === "object") {
    if (!body.request.generationConfig || typeof body.request.generationConfig !== "object") {
      body.request.generationConfig = {};
    }
    return body.request.generationConfig;
  }
  if (!body.generationConfig || typeof body.generationConfig !== "object") {
    body.generationConfig = {};
  }
  return body.generationConfig;
}

function setGeminiThinking(body, tc) {
  const gc = getGeminiGenerationConfig(body);
  gc.thinkingConfig = tc;
}

function ensureGeminiOutputFloor(body, floor, caps) {
  const cap = Number.isFinite(caps?.maxOutput) ? caps.maxOutput : floor;
  const target = Math.min(floor, cap);
  const gc = getGeminiGenerationConfig(body);
  const current = Number(gc.maxOutputTokens);
  if (!Number.isFinite(current) || current < target) {
    gc.maxOutputTokens = target;
  }
}

// Strip every known thinking field from a body (used before re-applying / when unsupported).
function stripAll(body) {
  delete body.thinking;
  delete body.reasoning_effort;
  delete body.reasoning;
  delete body.thinkingConfig;
  delete body.enable_thinking;
  delete body.thinking_budget;
  delete body.output_config;
  if (body.generationConfig) delete body.generationConfig.thinkingConfig;
  if (body.request?.generationConfig) delete body.request.generationConfig.thinkingConfig;
  if (body.params && typeof body.params === "object") {
    delete body.params.reasoning_effort;
    delete body.params.thinking;
  }
}

// Apply unified thinking config to body in the resolved provider-native format.
function applyFormat(fmt, body, cfg, caps, supportedLevels, display, model = "", budgetPassthrough = false, oSeries = false, strictLevels = false, prevReasoning = null) {
  const none = cfg.mode === "none";
  const canDisable = caps.thinkingCanDisable !== false;
  // Model cannot disable thinking → clamp "none" to minimal effort instead.
  let eff = none && !canDisable ? { mode: "level", level: "minimal" } : cfg;

  // Some endpoints expose only a subset of the standard effort levels. Use the
  // same nearest-level clamp as strict OpenAI-compatible providers, without
  // turning a native budget or automatic mode into a different request.
  if (caps.thinkingLevels && eff.mode === "level") {
    const level = clampToSupportedLevel(eff.level, supportedLevels);
    if (level && level !== eff.level) eff = { mode: "level", level };
  }

  switch (fmt) {
    case "openai": {
      // Strict providers (OpenAI o-series, Mistral) reject unsupported reasoning_effort values
      // (including "none" on always-on models): clamp onto the nearest supported level instead.
      if (none && canDisable) {
        if (oSeries) body.reasoning_effort = clampOSeriesLevel("none", supportedLevels);
        else if (strictLevels) body.reasoning_effort = clampToSupportedLevel("none", supportedLevels) || "none";
        else body.reasoning_effort = "none";
        break;
      }
      const level = toLevel(eff);
      // "auto" (Claude adaptive) is not in OpenAI's enum → omit, upstream default applies.
      if (level && level !== "auto") {
        body.reasoning_effort = normalizeOpenAILevel(level, supportedLevels, oSeries, strictLevels);
      }
      break;
    }
    case "openai-responses": {
      // The Responses API nests effort: reasoning:{effort,summary}. A top-level
      // reasoning_effort is rejected by strict upstreams (Meta: "unknown
      // parameter `reasoning_effort`"). Preserve client-supplied subfields
      // (such as summary:"detailed"|"concise"|"none") captured before stripAll,
      // and only default summary to "auto" when active reasoning omitted it.
      // When explicitly disabling ("none") on a model that can disable thinking,
      // emit reasoning:{...prev, effort:"none"} (clamped for oSeries/strictLevels)
      // instead of omitting the object (omitting lets models like gpt-5 fall back
      // to their default medium effort).
      // "auto" (Claude adaptive) is not in OpenAI's enum → omit, upstream default applies.
      if (none && canDisable) {
        const effort = oSeries
          ? clampOSeriesLevel("none", supportedLevels)
          : strictLevels
            ? clampToSupportedLevel("none", supportedLevels) || "none"
            : "none";
        // When reasoning is genuinely disabled ("none"), emit only { effort: "none" }
        // without summary/generate_summary (or OpenRouter fields) and without defaulting
        // summary to "auto". If clamped upward (oSeries/strictLevels), preserve any
        // allowlisted client options from prevReasoning.
        body.reasoning = effort === "none" ? { effort } : { ...(prevReasoning || {}), effort };
        delete body.reasoning_effort;
        break;
      }
      const level = toLevel(eff);
      if (level && level !== "auto") {
        body.reasoning = {
          ...(prevReasoning || {}),
          effort: normalizeOpenAILevel(level, supportedLevels, oSeries, strictLevels),
        };
        if (body.reasoning.summary == null || body.reasoning.summary === "") {
          body.reasoning.summary = "auto";
        }
      }
      delete body.reasoning_effort;
      break;
    }
    case "claude-adaptive": {
      if (none && canDisable) { body.thinking = { type: "disabled" }; break; }
      const level = toLevel(eff);
      // Models that can disable thinking need the explicit adaptive switch.
      // Permanently adaptive models such as Fable 5.1 accept effort directly. Claude
      // ones still get the switch when it carries a requested display: display
      // defaults to "omitted" there, so dropping it hides the thinking text. A
      // thinking-off request (clamped to minimal) asks for no thinking text.
      if (canDisable) body.thinking = { type: "adaptive", ...(display ? { display } : {}) };
      else if (display && level !== "minimal" && /claude/i.test(model)) body.thinking = { type: "adaptive", display };
      else delete body.thinking;
      // xhigh is model-gated (Opus/Sonnet 4.6 reject it) — clamp when not advertised.
      // Claude effort has no "minimal" (always-on models clamp "none" to it).
      body.output_config = { effort: level === "auto" ? "high"
        : level === "minimal" ? "low"
        : level === "xhigh" && !supportedLevels?.includes("xhigh") ? "high"
        : level };
      break;
    }
    case "claude-budget": {
      if (none && canDisable) { body.thinking = { type: "disabled" }; break; }
      const budget = toBudget(eff, caps.thinkingRange);
      // Floor on ENTRY: Anthropic 400s any budget below CLAUDE_MIN_BUDGET_TOKENS
      // and most models declare no thinkingRange to clamp with, so the web-standard
      // effort table's "minimal" (thinking.js:11 → 512) used to go straight out —
      // as did a client-sent budget_tokens < 1024. Mirrors the floor
      // prepareClaudeRequest already applies on the budget<max_tokens axis
      // (formats/claude.js:521). Consequence: "minimal" now means 1024.
      body.thinking = budget === -1
        ? { type: "enabled", ...(display ? { display } : {}) }
        : { type: "enabled", budget_tokens: Math.max(CLAUDE_MIN_BUDGET_TOKENS, budget || 8192), ...(display ? { display } : {}) };
      break;
    }
    case "gemini-level": {
      let level = none ? "minimal" : toGeminiThinkingLevel(eff, supportedLevels);
      // Models without a "minimal" tier (Gemini 4) reject it with 400 — clamp to the lowest supported level.
      const lowest = supportedLevels?.find((l) => l !== "none");
      if (supportedLevels?.length && lowest && !supportedLevels.includes(level)) level = lowest;
      setGeminiThinking(body, { thinkingLevel: level, includeThoughts: level !== "minimal" });
      ensureGeminiOutputFloor(body, geminiLevelOutputFloor(level), caps);
      break;
    }
    case "gemini-budget": {
      if (none && canDisable) { setGeminiThinking(body, { thinkingBudget: 0, includeThoughts: false }); break; }
      const budget = toBudget(eff, caps.thinkingRange);
      setGeminiThinking(body, { thinkingBudget: budget ?? -1, includeThoughts: true });
      ensureGeminiOutputFloor(body, geminiBudgetOutputFloor(budget ?? -1), caps);
      break;
    }
    case "zai": {
      // Z.ai ignores thinking.disabled → must use enable_thinking:false to turn off.
      if (none && canDisable) { body.enable_thinking = false; delete body.thinking; break; }
      body.thinking = { type: "enabled" };
      // reasoning_effort is only read by z.ai from GLM-5.2 onward — older GLM ignores it
      // (see thinkingEffortSupported in capabilities.js). Skip on unsupported models so we
      // don't send a field the API doesn't recognize.
      if (caps.thinkingEffortSupported) {
        const zaiLvl = toLevel(eff);
        // GLM-5.3 only accepts exactly low|high|max (anything else errors); GLM-5.2 accepts
        // a wider set but z.ai maps low/medium->high and xhigh->max server-side anyway, so
        // this 3-value mapping matches both.
        body.reasoning_effort = (zaiLvl === "low" || zaiLvl === "minimal") ? "low"
          : (zaiLvl === "high" || zaiLvl === "medium") ? "high"
          : "max";
      }
      break;
    }
    case "qwen": {
      if (none && canDisable) { body.enable_thinking = false; break; }
      body.enable_thinking = true;
      const budget = toBudget(eff, caps.thinkingRange);
      if (Number.isFinite(budget) && budget > 0) body.thinking_budget = budget;
      break;
    }
    case "deepseek": {
      if (none && canDisable) { body.thinking = { type: "disabled" }; break; }
      // Keep an explicit budget captured before translation/stripAll; strict
      // DeepSeek-compatible hosts validate it when thinking is enabled.
      body.thinking = budgetPassthrough && cfg.mode === "budget" && Number.isFinite(cfg.budget) && cfg.budget > 0
        ? { type: "enabled", budget_tokens: cfg.budget }
        : { type: "enabled" };
      // DeepSeek's own API collapses low/medium→high and xhigh/max→max, so the wire
      // stays on {high,max} for it. The declared levels win where they disagree:
      // zen's free deepseek-v4.1-flash publishes low|high|max and its upstream takes
      // the level verbatim, so collapsing "low" would make that level unreachable.
      // Some backends (mimo v2.5-pro/v2.6 on opencode-go, probed live) 400 on "max"
      // — clamp to high when the declared levels exclude it.
      const level = toLevel(eff);
      const want = level === "xhigh" || level === "max" ? "max"
        : (level === "low" || level === "minimal") && supportedLevels?.includes("low") ? "low"
        : "high";
      body.reasoning_effort = want === "max" && supportedLevels && !supportedLevels.includes("max") ? "high" : want;
      break;
    }
    case "kimi": {
      if (none && canDisable) { body.thinking = { type: "disabled" }; break; }
      const effort = toKimiReasoningEffort(eff);
      if (effort) body.reasoning_effort = effort;
      break;
    }
    case "minimax": {
      // M3 adaptive; M2.x cannot disable (handled via canDisable clamp).
      body.thinking = { type: none && canDisable ? "disabled" : "adaptive" };
      break;
    }
    case "hunyuan": {
      if (none && canDisable) { body.thinking = { type: "disabled" }; break; }
      const budget = toBudget(eff, caps.thinkingRange);
      body.thinking = budget === -1 ? { type: "enabled" } : { type: "enabled", budget_tokens: budget || 8192 };
      break;
    }
    case "step": {
      if (none && canDisable) break;
      const level = toLevel(eff);
      if (level && level !== "auto") body.reasoning_effort = level === "xhigh" || level === "max" ? "high" : level;
      break;
    }
    case "nous": {
      // Nous's first-party client omits `reasoning` when disabled and sends a
      // nested object when enabled. The API does not advertise top-level
      // `reasoning_effort` for all models, so send nested `reasoning`.
      if (none && canDisable) break;
      let level = eff.mode === "auto" ? "medium" : toLevel(eff);
      // Declared levels are none|low|medium|high (thinkingLevels.js); nothing
      // documents minimal/xhigh/max as accepted → clamp instead of forwarding raw (fork).
      if (level === "minimal") level = "low";
      else if (level === "xhigh" || level === "max" || level === "ultra") level = "high";
      body.reasoning = {
        enabled: true,
        ...(level ? { effort: level } : {}),
      };
      break;
    }
    case "tokenrouter": {
      // TokenRouter's reasoning_effort enum is low/medium/high/xhigh/max — it rejects
      // "none"/"auto" with a 400 and supports "max" natively (no clamp like openai).
      // "none" → omit the field so the upstream default applies; pass levels through.
      if (none || eff.mode === "auto") break;
      const level = toLevel(eff);
      if (level) body.reasoning_effort = level;
      break;
    }
    case "kiro":
      // Kiro thinking handled via system-tag injection in openai-to-kiro.js; no body field here.
      break;
    case "commandcode": {
      // Native CLI sends reasoning_effort inside params of the /alpha/generate envelope.
      if (!body.params || typeof body.params !== "object") body.params = {};
      if (none && canDisable) {
        delete body.params.reasoning_effort;
        break;
      }
      const rawLevel = toLevel(eff);
      const level = rawLevel === "auto" ? "high"
        : rawLevel === "minimal" ? "low"
        : rawLevel;
      const validLevels = ["off", "low", "medium", "high", "xhigh", "max"];
      if (level && validLevels.includes(level)) {
        body.params.reasoning_effort = level;
      }
      break;
    }
    default:
      break;
  }
}

// Public entry: normalize thinking for the resolved target format.
// Mutates and returns body. No-op when model has no reasoning capability.
// `intent` is a pre-captured config (from captureThinking on the original body);
// falls back to extracting from the current body when omitted.
export function applyThinking(targetFormat, model, body, provider = null, intent = undefined) {
  if (!body || typeof body !== "object") return body;

  const { cleanModel, override } = parseSuffix(model);
  const caps = getCapabilitiesForModel(provider, cleanModel);

  // Model cannot reason → strip any stray thinking fields.
  if (!caps.reasoning) {
    stripAll(body);
    return body;
  }
  let cfg = override || intent || extractThinking(body);
  if (!cfg) return body;

  const supportedLevels = getThinkingLevels(provider, cleanModel);
  if (override?.level === CODEX_PERSISTENT.level && !supportedLevels?.includes(override.level)) {
    cfg = intent || extractThinking(body);
    if (!cfg) return body;
  }
  const fmt = resolveFormat(targetFormat, cleanModel, provider);
  // Anthropic's `display` (summarized | omitted) decides whether thinking text
  // comes back at all; keep what the client asked for instead of resetting it.
  // An OpenAI-shaped client's ask arrives via the captured intent instead.
  const display = typeof body.thinking?.display === "string" ? body.thinking.display : intent?.display;
  const prevReasoning = pickResponsesReasoning(intent?.reasoning) || pickResponsesReasoning(body.reasoning);
  stripAll(body);
  // OpenAI o-series clamp is scoped to the openai provider; Mistral validates
  // reasoning_effort strictly per model (400 on unsupported values) so clamp to its
  // declared level set as well. SubQ Savant documents low/high/max as the
  // canonical efforts; medium/xhigh are documented compatibility aliases that
  // run as high/max upstream, so the wire request clamps into the advertised
  // canonical set. Every other provider keeps the previous pass-through.
  const oSeries = provider === "openai" && isOpenAIOSeriesModel(cleanModel);
  const strictLevels = provider === "mistral" || SUBQ_SAVANT_MODELS.has(cleanModel);
  applyFormat(fmt, body, cfg, caps, supportedLevels, display, cleanModel, isOpenAICompatibleNode(provider), oSeries, strictLevels, prevReasoning);
  return body;
}
