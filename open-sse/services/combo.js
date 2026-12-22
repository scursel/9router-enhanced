/**
 * Shared combo (model combo) handling with fallback support
 */

import { checkFallbackError, formatRetryAfter } from "./accountFallback.js";
import { classifyClaudeError } from "../utils/claudeCloaking.js";
import { unavailableResponse } from "../utils/error.js";
import { CAPABILITY_TIER, createCapabilityRanker } from "./capacityAdapter.js";
import { parseModel } from "./model.js";
import { extractTextContent } from "../translator/formats/gemini.js";
import { saveComboAttemptFailure } from "../handlers/chatCore/requestDetail.js";
import { COMBO_STREAM_READINESS_TIMEOUT_MS } from "../config/runtimeConfig.js";
import {
  peekStreamForContent,
  reconstructStream,
  isNoRetryFinish,
  markReasoningAsContentResponse,
  shouldCountReasoningAsContent,
} from "./emptyFailover.js";
import {
  getStickyComboModel,
  setStickyComboModel,
  clearStickyComboSession,
  orderModelsByChoice,
} from "./systemoneRouter.js";

/**
 * Dispatch options for one combo member attempt (fed to handleChatCore).
 *
 * A member that still has a next member behind it — in this combo or, for a
 * nested combo, in its parent — should fail fast: no same-upstream retries,
 * and a short budget for its stream to produce output. The last member keeps
 * the historical retries and first-chunk timeout: there is nothing faster to
 * fall back to, so giving up early would only turn a slow answer into an error.
 */
export function resolveMemberDispatchOptions(attemptUsage) {
  if (!attemptUsage?.hasNextMember) return { skipUpstreamRetry: false, streamReadinessTimeoutMs: undefined };
  return { skipUpstreamRetry: true, streamReadinessTimeoutMs: COMBO_STREAM_READINESS_TIMEOUT_MS };
}

/**
 * Persist the trace of ONE failed member attempt (D13/CB2).
 *
 * This is the only place that holds combo + member + failure status at the same
 * time: the account-level fallback lives below `handleSingleModel`, and the
 * client only ever sees the final response. So the loop's own failure sites —
 * the terminal error answer, the fallback error answer and the exception — are
 * exactly the set that gets a line. A member whose accounts were all skipped
 * BEFORE the provider was reached (`attemptUsage.reachedUpstream` never flipped
 * by chat.js) is not a failed attempt and writes nothing.
 *
 * Never awaited and wrapped twice over (here and in the writer): a reporting
 * gap must not change the response nor stop the fallback chain (F12 pattern).
 */
// A soft-missed 2xx that will not be returned: release its upstream stream.
function discardBody(response) {
  try {
    response?.body?.cancel?.().catch?.(() => {});
  } catch {
    // already consumed or locked — nothing to release
  }
}

function recordAttemptFailure(attemptUsage, status, error) {
  try {
    if (!attemptUsage?.comboName || !attemptUsage.reachedUpstream) return;
    const { comboName, member, attempt, connectionId, apiKey, endpoint, adapter, requestId } = attemptUsage;
    const { provider, model } = parseModel(member);
    saveComboAttemptFailure({
      comboName,
      member,
      provider: provider || "unknown",
      model: model || member,
      attempt,
      status,
      error,
      connectionId,
      apiKey,
      endpoint,
      adapter: adapter || undefined,
      requestId: requestId || undefined,
    });
  } catch (err) {
    // Never break the chain for a log line — but leave one warn (message only, no stack).
    console.warn(`[combo] attempt-failure write swallowed combo=${attemptUsage?.comboName || "?"} member=${attemptUsage?.member || "?"} err=${String(err?.message || err)}`);
  }
}


// Peek a 2xx combo response for real content. Returns null for non-SSE responses (leave
// them untouched). For SSE, returns { outcome: "content"|"empty", finishReason, response }
// where `response` is a faithful replay of the original stream (head buffer + live reader).
async function peekComboResponse(result, log, { countReasoningAsContent = false } = {}) {
  const ct = (result.headers?.get?.("content-type") || "").toLowerCase();
  if (!result.body || !ct.includes("text/event-stream")) return null;
  const allowReasoning = Boolean(countReasoningAsContent || shouldCountReasoningAsContent(result));
  const peeked = await peekStreamForContent(result.body, { countReasoningAsContent: allowReasoning });
  const response = new Response(reconstructStream(peeked.head, peeked.reader, peeked.pendingRead), {
    status: result.status,
    statusText: result.statusText,
    headers: result.headers,
  });
  if (allowReasoning) markReasoningAsContentResponse(response);
  return { outcome: peeked.outcome, finishReason: peeked.finishReason, timedOut: peeked.timedOut, response };
}

const DROP_WHEN_UNMET = new Set(["videoInput"]);

export function filterUnusableMediaModels(models, required, comboLookup, ancestors) {
  if (!required?.size || models.length <= 1) return models;
  const strict = new Set([...required].filter((cap) => DROP_WHEN_UNMET.has(cap)));
  if (!strict.size) return models;
  const rank = createCapabilityRanker(strict, comboLookup, ancestors);
  // A text-only seat can answer 200 after silently discarding the video.
  const capable = models.filter((model) => rank(model) !== CAPABILITY_TIER.UNSUPPORTED);
  return capable.length > 0 && capable.length < models.length ? capable : models;
}

// Prefixes used when flattening tool turns into plain prose for panel models.
const TOOL_CALL_PREFIX = "[Called tools: ";
const TOOL_RESULT_PREFIX = "[Tool result: ";

// Flatten tool turns into prose so panel models keep the context but can't loop
// on tools: drop the request's tools, turn tool/function results into assistant
// text, and inline assistant tool_calls names instead of the structured field.
function flattenToolHistory(messages) {
  return messages
    .filter((msg) => msg)
    .map((msg) => {
      if (msg.role === "tool" || msg.role === "function") {
        return { role: "assistant", content: `${TOOL_RESULT_PREFIX}${extractTextContent(msg.content) || String(msg.content ?? "")}]` };
      }
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        const { tool_calls, ...rest } = msg;
        const names = tool_calls.map((c) => c?.function?.name || c?.name || "tool").join(", ");
        const base = extractTextContent(rest.content) || (typeof rest.content === "string" ? rest.content : "");
        return { ...rest, content: `${base}${base ? "\n" : ""}${TOOL_CALL_PREFIX}${names}]` };
      }
      if (Array.isArray(msg.content)) {
        const hasToolUse = msg.content.some((c) => c.type === "tool_use");
        const hasToolResult = msg.content.some((c) => c.type === "tool_result");
        if (hasToolUse || hasToolResult) {
          const textParts = [];
          const toolNames = [];
          const toolResults = [];
          for (const block of msg.content) {
            if (block.type === "text" && block.text) textParts.push(block.text);
            if (block.type === "tool_use") toolNames.push(block.name || "tool");
            if (block.type === "tool_result") toolResults.push(extractTextContent(block.content) || String(block.content ?? ""));
          }
          const { ...rest } = msg;
          let newContent = textParts.join("\n");
          if (toolNames.length > 0) {
            newContent = `${newContent}${newContent ? "\n" : ""}${TOOL_CALL_PREFIX}${toolNames.join(", ")}]`;
          }
          if (toolResults.length > 0) {
            newContent = `${newContent}${newContent ? "\n" : ""}${TOOL_RESULT_PREFIX}${toolResults.join("\n")}]`;
          }
          return { ...rest, content: newContent };
        }
      }
      return msg;
    });
}

// Stable ties preserve fallback and round-robin order.
export function reorderByCapabilities(models, required, comboLookup = null, rank = null, ancestors = null) {
  if (!required?.size || !Array.isArray(models) || models.length <= 1) return models;
  models = filterUnusableMediaModels(models, required, comboLookup, ancestors);
  const tierOf = rank || createCapabilityRanker(required, comboLookup, ancestors);
  const reordered = models
    .map((model) => ({ model, tier: tierOf(model) }))
    .sort((a, b) => a.tier - b.tier)
    .map(({ model }) => model);
  return reordered.every((m, i) => m === models[i]) ? models : reordered;
}

// Defer the original attempts, including their branch-specific adapter and sticky state.
function planComboAttempts(models, run, onFailure, comboLookup, rank, deferUnsupported, usage) {
  const attempts = models.map((model, index) => ({ model, run, onFailure, usage, index }));
  if (!rank || !comboLookup) return attempts;
  const split = models.findIndex((model) => rank(model) === CAPABILITY_TIER.UNSUPPORTED);
  const capable = split < 0 ? models.length : split;
  if (!deferUnsupported && capable < 2) return attempts;

  // Nested fallbacks follow all capable siblings but precede this combo's last resorts.
  let insertAt = capable;
  const defer = (later) => {
    attempts.splice(insertAt, 0, ...later);
    insertAt += later.length;
  };
  for (let i = 0; i < capable; i++) {
    if (Object.hasOwn(comboLookup, models[i])) attempts[i].defer = defer;
  }
  if (deferUnsupported) {
    for (let i = capable; i < attempts.length; i++) attempts[i].lastResort = true;
  }
  return attempts;
}

/**
 * Track rotation state per combo (for round-robin strategy)
 * @type {Map<string, { index: number, consecutiveUseCount: number }>}
 */
const comboRotationState = new Map();

// Trailing run of items after the last assistant/model turn = the current user
// turn. It may span several messages (e.g. text + image split across blocks),
// so we return all of them. History media (older turns) must not pin the combo
// to a vision model — those get stripped + placeholdered downstream instead.
function trailingUserItems(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return [];
  const isAssistant = (r) => r === "assistant" || r === "model";
  let i = arr.length - 1;
  while (i >= 0 && !isAssistant(arr[i]?.role)) i--;
  return arr.slice(i + 1);
}

// Detect which capabilities a request needs. Modalities (vision/pdf) are scanned
// only on the current user turn; "search" is request-wide (lives in tools).
// Returns a Set of: "vision" | "pdf" | "search".
export function detectRequiredCapabilities(body) {
  const required = new Set();
  if (!body || typeof body !== "object") return required;

  const addByMime = (mime) => {
    if (typeof mime !== "string") return;
    if (mime.startsWith("image/")) required.add("vision");
    else if (mime === "application/pdf") required.add("pdf");
    else if (mime.startsWith("audio/")) required.add("audioInput");
    else if (mime.startsWith("video/")) required.add("videoInput");
  };

  const scanBlock = (b) => {
    if (!b || typeof b !== "object") return;
    const t = b.type;
    if (t === "image_url" || t === "input_image") {
      // A data:video/* URI in an image slot is video (the OpenAI filter turns it into video_url).
      const url = typeof b.image_url === "string" ? b.image_url : b.image_url?.url;
      required.add(typeof url === "string" && url.startsWith("data:video/") ? "videoInput" : "vision");
    }
    if (t === "image") required.add("vision");
    if (t === "input_audio" || t === "audio_url" || t === "audio") required.add("audioInput");
    if (t === "input_video" || t === "video_url" || t === "video") required.add("videoInput");
    if (t === "file" || t === "document" || t === "input_file") {
      // Infer modality from embedded mime when available; fall back to pdf for generic files.
      let fmime = null;
      if (b.input_audio?.format) fmime = `audio/${b.input_audio.format}`;
      else if (b.file?.file_data) fmime = String(b.file.file_data).match(/^data:([^;,]+)/)?.[1];
      else if (b.source?.media_type) fmime = b.source.media_type;
      else if (b.source?.data) fmime = String(b.source.data).match(/^data:([^;,]+)/)?.[1];
      if (fmime) addByMime(fmime);
      else required.add("pdf");
    }
    // gemini parts: inlineData/fileData carry a mime
    addByMime(b.inlineData?.mimeType || b.fileData?.mimeType);
  };

  const scanContent = (content) => {
    if (Array.isArray(content)) for (const b of content) scanBlock(b);
  };

  const scanMessage = (m) => {
    if (!m || typeof m !== "object") return;

    // Ollama / Hermes images array (strings or objects)
    if (Array.isArray(m.images) && m.images.length > 0) {
      required.add("vision");
    }

    // Vercel AI SDK / Hermes attachments / experimental_attachments
    const attachments = m.experimental_attachments || m.attachments;
    if (Array.isArray(attachments)) {
      for (const att of attachments) {
        if (!att) continue;
        const mime = att.contentType || att.mediaType || (typeof att.url === "string" && att.url.match(/^data:([^;,]+)/)?.[1]);
        if (mime) addByMime(mime);
        else if (att.url || att.data) required.add("vision");
      }
    }

    // Direct message-level modality properties
    if (m.image_url || m.image) required.add("vision");
    if (m.audio_url || m.audio) required.add("audioInput");

    // Scan array content blocks
    scanContent(m.content);

    // Scan string content for embedded data URIs
    if (typeof m.content === "string") {
      if (m.content.includes("data:image/")) required.add("vision");
      else if (m.content.includes("data:audio/")) required.add("audioInput");
      else if (m.content.includes("data:application/pdf")) required.add("pdf");
    }
  };

  // Modalities: current user turn only (trailing user run across each known shape).
  for (const m of trailingUserItems(body.messages)) scanMessage(m);              // openai / claude / hermes / ollama
  for (const it of trailingUserItems(body.input)) scanContent(it.content);       // responses
  const contents = body.contents || body.request?.contents;                      // gemini / antigravity
  for (const c of trailingUserItems(contents)) scanContent(c.parts);

  // search: temporarily disabled in auto-switch (feature not wired yet).

  return required;
}

function normalizeStickyLimit(stickyLimit) {
  const parsed = Number.parseInt(stickyLimit, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function rotateModelsFromIndex(models, currentIndex) {
  const rotatedModels = [...models];
  for (let i = 0; i < currentIndex; i++) {
    const moved = rotatedModels.shift();
    rotatedModels.push(moved);
  }
  return rotatedModels;
}

/**
 * Get rotated model list based on strategy
 * @param {string[]} models - Array of model strings
 * @param {string} comboName - Name of the combo
 * @param {string} strategy - "fallback" or "round-robin"
 * @param {number|string} [stickyLimit=1] - Requests per combo model before switching
 * @returns {string[]} Rotated models array
 */
export function getRotatedModels(models, comboName, strategy, stickyLimit = 1) {
  if (!models || models.length <= 1 || strategy !== "round-robin") {
    return models;
  }

  const rotationKey = comboName || "__default__";
  const normalizedStickyLimit = normalizeStickyLimit(stickyLimit);
  const existingState = comboRotationState.get(rotationKey);
  const state = typeof existingState === "number"
    ? { index: existingState, consecutiveUseCount: 0 }
    : (existingState || { index: 0, consecutiveUseCount: 0 });

  const currentIndex = state.index % models.length;
  const rotatedModels = rotateModelsFromIndex(models, currentIndex);
  const nextUseCount = state.consecutiveUseCount + 1;

  if (nextUseCount >= normalizedStickyLimit) {
    comboRotationState.set(rotationKey, {
      index: (currentIndex + 1) % models.length,
      consecutiveUseCount: 0,
    });
  } else {
    comboRotationState.set(rotationKey, {
      index: currentIndex,
      consecutiveUseCount: nextUseCount,
    });
  }

  return rotatedModels;
}

/**
 * Reset in-memory rotation state when combo/settings change
 * @param {string} [comboName] - Combo name to reset; omit to clear all
 */
export function resetComboRotation(comboName) {
  if (comboName) {
    comboRotationState.delete(comboName);
    clearStickyComboSession(comboName);
  } else {
    comboRotationState.clear();
    clearStickyComboSession();
  }
}

/**
 * Get combo models from combos data
 * @param {string} modelStr - Model string to check
 * @param {Array|Object} combosData - Array of combos or object with combos
 * @returns {string[]|null} Array of models or null if not a combo
 */
export function getComboModelsFromData(modelStr, combosData) {
  // Don't check if it's in provider/model format
  if (modelStr.includes("/")) return null;
  
  // Handle both array and object formats
  const combos = Array.isArray(combosData) ? combosData : (combosData?.combos || []);
  
  const combo = combos.find(c => c.name === modelStr);
  if (combo && combo.models && combo.models.length > 0) {
    return combo.models;
  }
  return null;
}

/**
 * Detect whether a 2xx JSON response contains zero usable content
 * (e.g. empty assistant message with in_progress/incomplete)
 * so combo fallback can continue to the next model.
 */
export function isZeroContentResponse(data) {
  if (!data || typeof data !== "object") return false;

  // OpenAI chat format
  if (Array.isArray(data.choices)) {
    if (data.choices.length === 0) return true;
    const choice = data.choices[0];
    if (!choice) return true;

    const msg = choice.message || choice.delta;
    const content = msg?.content;
    const hasContent = typeof content === "string" ? content.trim().length > 0 : (Array.isArray(content) && content.length > 0);
    const hasToolCalls = (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) || Boolean(msg?.function_call);
    const hasReasoning = typeof msg?.reasoning_content === "string" ? msg.reasoning_content.trim().length > 0 : false;

    const finish = choice.finish_reason;
    const isNormalFinish = finish === "stop" || finish === "length" || finish === "tool_calls" || finish === "function_call";

    if (!hasContent && !hasToolCalls && !hasReasoning && (!isNormalFinish || finish === "in_progress" || finish === "incomplete")) {
      return true;
    }
  }

  // Anthropic messages format
  if (Array.isArray(data.content)) {
    const hasContent = data.content.some((c) => (c.type === "text" && c.text?.trim().length > 0) || c.type === "tool_use");
    const stopReason = data.stop_reason;
    if (!hasContent && (!stopReason || stopReason === "in_progress" || stopReason === "incomplete")) {
      return true;
    }
  }

  return false;
}

/**
 * Handle combo chat with fallback
 * @param {Object} options
 * @param {Object} options.body - Request body
 * @param {string[]} options.models - Array of model strings to try
 * @param {Function} options.handleSingleModel - (body, modelStr, defer?) => Promise<Response>
 * @param {Object} options.log - Logger object
 * @param {string} [options.comboName] - Name of the combo (for round-robin tracking)
 * @param {Object} [options.attemptUsage] - Caller-owned scratch carrying the
 *   identity of the CURRENT member attempt, so failed attempts can be persisted
 *   with their combo (D13/CB2). The loop resets and fills
 *   `comboName`/`member`/`attempt`/`reachedUpstream` before each dispatch; the
 *   caller (chat.js) flips `reachedUpstream` past the breaker/capacity gates and
 *   fills `connectionId`, plus the per-request `apiKey`/`endpoint`. Deferred
 *   attempts keep the scratch of the combo that originally planned them.
 *   Absent ⇒ this loop records no combo-attributed usage (capability adapter,
 *   other modalities: behaviour identical to before this feature).
 * @param {string} [options.comboStrategy] - Strategy: "fallback", "round-robin", or "smart"
 * @param {number|string} [options.comboStickyLimit=1] - Requests per combo model before switching
 * @param {boolean} [options.autoSwitch=true] - Capability auto-switching
 * @param {Function} [options.shouldContinueOnSuccess] - Treat a 2xx as a soft miss when true
 * @param {Object} [options.comboLookup] - Combo members by name for this request
 * @param {Set<string>} [options.comboPath] - Active ancestors for nested capability lookups
 * @param {Function} [options.capabilityRank] - Shared adapter and routing rank for this branch
 * @param {Function} [options.deferUnsupported] - Queue last-resort attempts behind capable siblings
 * @param {string|null} [options.sessionId=null] - Client session identifier for prompt cache retention
 * @param {string} [options.smartPolicy="smart"] - Policy: "smart" (adaptive ≥80%), "strict" (lock 1st model), "per-turn", or "custom"
 * @param {boolean} [options.sessionSticky=true] - Keep chosen model across session requests to retain prompt cache
 * @param {number} [options.confidenceThreshold=0.8] - Minimum confidence required for model switch (0-1)
 * @param {Function|null} [options.resolveSmartChoice=null] - Smart router resolver callback: (body, models) => Promise<{ choice, probabilities, confidence } | null>
 * @returns {Promise<Response>}
 */
export async function handleComboChat({
  body,
  models,
  handleSingleModel,
  log,
  comboName,
  attemptUsage,
  comboStrategy,
  comboStickyLimit = 1,
  autoSwitch = true,
  shouldContinueOnSuccess,
  comboLookup = null,
  comboPath = null,
  capabilityRank = null,
  deferUnsupported = null,
  sessionId = null,
  smartPolicy = "smart",
  sessionSticky = true,
  confidenceThreshold = 0.8,
  resolveSmartChoice = null,
  countReasoningAsContent = false,
}) {
  let rotatedModels = models;
  let activeStickyModel = null;

  if (comboStrategy === "smart") {
    const policy = (typeof smartPolicy === "string" ? smartPolicy : "smart").toLowerCase();
    const isPerTurn = policy === "per-turn" || sessionSticky === false;
    const isStrict = policy === "strict";

    let switchThreshold = 0.8;
    if (policy === "custom") {
      const custom = Number(confidenceThreshold);
      if (Number.isFinite(custom) && custom > 0) switchThreshold = custom;
    } else if (policy === "smart-switch-70") switchThreshold = 0.7;
    else if (policy === "smart-switch-90") switchThreshold = 0.9;
    else if (policy.startsWith("smart-switch") || policy === "smart") {
      const custom = Number(confidenceThreshold);
      if (Number.isFinite(custom) && custom > 0) switchThreshold = custom;
    }

    if (!isPerTurn && sessionId) {
      activeStickyModel = getStickyComboModel(comboName, sessionId, models);
    }

    if (activeStickyModel) {
      if (isStrict) {
        // Strict Lock: re-use sticky model without invoking System One (0ms, 0 extra tokens)
        rotatedModels = [activeStickyModel, ...models.filter((m) => m !== activeStickyModel)];
        log.info("COMBO", `smart-router [strict] locked session "${sessionId}" → ${activeStickyModel}`);
      } else if (typeof resolveSmartChoice === "function") {
        // Smart Switch (Adaptive): check if the user's task drastically shifted
        try {
          const smartResult = await resolveSmartChoice(body, models);
          const newChoice = smartResult?.choice;
          const conf = typeof smartResult?.confidence === "number" ? smartResult.confidence : null;

          if (newChoice && newChoice !== activeStickyModel && models.includes(newChoice) && conf !== null && conf >= switchThreshold) {
            // Task changed with high confidence: switch model and update session
            rotatedModels = orderModelsByChoice(models, smartResult);
            log.info("COMBO", `smart-router [smart-switch] task changed → switched from ${activeStickyModel} to ${newChoice} (confidence: ${conf} >= ${switchThreshold})`);
            if (sessionId) {
              setStickyComboModel(comboName, sessionId, newChoice);
              activeStickyModel = newChoice;
            }
          } else {
            // Stay on current model to preserve warm prompt cache
            rotatedModels = [activeStickyModel, ...models.filter((m) => m !== activeStickyModel)];
            log.info("COMBO", `smart-router [smart-switch] retained prompt cache model "${activeStickyModel}"`);
          }
        } catch (err) {
          // Fail open to active sticky model
          rotatedModels = [activeStickyModel, ...models.filter((m) => m !== activeStickyModel)];
          log.warn("COMBO", `smart-router error, retained model "${activeStickyModel}"`, { error: err?.message || String(err) });
        }
      } else {
        rotatedModels = [activeStickyModel, ...models.filter((m) => m !== activeStickyModel)];
      }
    } else if (typeof resolveSmartChoice === "function") {
      // Turn 1 or per-turn: evaluate System One to select initial model
      try {
        const smartResult = await resolveSmartChoice(body, models);
        const conf = typeof smartResult?.confidence === "number" ? smartResult.confidence : null;

        if (smartResult?.choice && models.includes(smartResult.choice)) {
          if (switchThreshold > 0 && conf !== null && conf < switchThreshold) {
            log.info("COMBO", `smart-router confidence (${conf}) below threshold (${switchThreshold}), fallback to order: [${models.join(", ")}]`);
          } else {
            rotatedModels = orderModelsByChoice(models, smartResult);
            log.info("COMBO", `smart-router selected ${smartResult.choice} (confidence: ${conf ?? "N/A"})`);
            if (!isPerTurn && sessionId) {
              setStickyComboModel(comboName, sessionId, smartResult.choice);
              activeStickyModel = smartResult.choice;
            }
          }
        } else {
          log.info("COMBO", `smart-router no decision, fallback to order: [${models.join(", ")}]`);
        }
      } catch (err) {
        log.warn("COMBO", `smart-router error, fallback to order: [${models.join(", ")}]`, { error: err?.message || String(err) });
      }
    }
  } else {
    // Apply rotation strategy if enabled
    rotatedModels = getRotatedModels(models, comboName, comboStrategy, comboStickyLimit);
  }

  let rank = null;
  // Auto-switch: float models that satisfy the request's required capabilities to the front.
  if (autoSwitch) {
    const required = detectRequiredCapabilities(body);
    if (required.size > 0) {
      rank = capabilityRank || createCapabilityRanker(required, comboLookup, comboPath);
      const reordered = reorderByCapabilities(rotatedModels, required, comboLookup, rank, comboPath);
      if (reordered[0] !== rotatedModels[0]) {
        log.info("COMBO", `auto-switch for [${[...required].join(",")}] → ${reordered[0]}`);
      }
      rotatedModels = reordered;
    }
  }
  
  let lastError = null;
  let earliestRetryAfter = null;
  let lastStatus = null;
  let lastSoftSuccess = null;
  // One entry per member that failed, so the final error says what was actually
  // tried. Without it, a combo whose FIRST member returned 403 answered 403 with
  // the LAST member's message — indistinguishable from "it never tried the rest".
  const failures = [];
  // First member that rejected the REQUEST itself (upstream `requestScoped`):
  // { response, status, body, message }. When no member serves the request it is
  // the actionable answer (see the end of the loop).
  let requestScopedFailure = null;
  // Release bodies held for a fallback answer once another response is returned.
  const releaseHeld = () => {
    discardBody(lastSoftSuccess);
    discardBody(requestScopedFailure?.response);
  };

  const clearSticky = activeStickyModel && sessionId ? (model) => {
    if (model === activeStickyModel) clearStickyComboSession(comboName, sessionId);
  } : null;
  if (attemptUsage) attemptUsage.comboName = comboName || null;
  const attempts = planComboAttempts(rotatedModels, handleSingleModel, clearSticky, comboLookup, rank, deferUnsupported, attemptUsage);
  for (let i = 0; i < attempts.length; i++) {
    const { model: modelStr, run, defer, onFailure, lastResort, usage, index } = attempts[i];
    // Hand off only after visiting children, so their last resorts keep depth-first order.
    if (deferUnsupported && lastResort) {
      deferUnsupported(attempts.slice(i));
      break;
    }
    const isLastModel = i === attempts.length - 1 && !attemptUsage?.parentHasNextMember;
    if (usage) {
      usage.member = modelStr;
      usage.attempt = index + 1;
      usage.reachedUpstream = false;
      usage.connectionId = undefined;
      usage.adapter = usage.adapterByModel?.[modelStr] ?? null;
      usage.hasNextMember = !isLastModel;
    }
    log.info("COMBO", `Trying model ${i + 1}/${attempts.length}: ${modelStr}`);

    try {
      const result = defer ? await run(body, modelStr, defer) : await run(body, modelStr);
      
      // Success (2xx). A 2xx is necessary but NOT sufficient: Gemini aborts (e.g.
      // MALFORMED_FUNCTION_CALL) still return 200 and stream empty content, which would
      // otherwise be delivered as a successful empty answer with no failover.
      // Order: the caller's opt-in continue policy first (fork), then upstream's SSE
      // empty-content peek, then the JSON zero-content soft miss on a non-final seat.
      if (result.ok) {
        if (typeof shouldContinueOnSuccess === "function") {
          let cont = false;
          try {
            cont = await shouldContinueOnSuccess(result, { modelStr, index: i, models: rotatedModels });
          } catch {
            cont = false;
          }
          if (cont) {
            discardBody(lastSoftSuccess);
            lastSoftSuccess = result;
            recordAttemptFailure(usage, result.status, new Error("2xx rejected by the continue policy (soft miss)"));
            log.warn("COMBO", `Model ${modelStr} soft-miss (continue policy), trying next`);
            continue;
          }
        }

        let peeked = null;
        try {
          peeked = await peekComboResponse(result, log, { countReasoningAsContent });
        } catch (peekErr) {
          // peekStreamForContent is written not to throw; if reconstruction/Response
          // construction ever does, result.body is already locked by getReader() and can no
          // longer be streamed. Returning `result` would hand the client a locked, unreadable
          // body. Degrade to a clean, valid (empty) SSE stream instead.
          log.warn("COMBO", `empty-peek error on ${modelStr}, returning empty SSE: ${peekErr?.message || peekErr}`);
          releaseHeld();
          return new Response("data: [DONE]\n\n", {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }

        if (!peeked) {
          // The zero-content JSON check applies on a non-final seat.
          if (!isLastModel) {
            const contentType = result.headers?.get?.("content-type") || "";
            if (contentType.includes("application/json")) {
              try {
                const peekBody = await result.clone().json();
                if (isZeroContentResponse(peekBody)) {
                  log.warn("COMBO", `Model ${modelStr} returned HTTP 200 with zero usable content, falling back to next model`);
                  onFailure?.(modelStr);
                  discardBody(lastSoftSuccess);
                  lastSoftSuccess = result;
                  recordAttemptFailure(usage, result.status, new Error("2xx rejected: zero usable content"));
                  continue;
                }
              } catch {
                // Not JSON / unreadable: treat as a normal success.
              }
            }
          }

          releaseHeld();
          log.info("COMBO", `Model ${modelStr} succeeded`);
          return result;
        }

        if (peeked.outcome === "content") {
          releaseHeld();
          log.info("COMBO", `Model ${modelStr} succeeded${peeked.timedOut ? " (peek deadline; committed)" : ""}`);
          return peeked.response;
        }

        // Empty generation. Fall through to the next candidate unless this is a legitimately
        // empty class (content filter) or the last candidate — in which case return the
        // (empty) response as-is, preserving prior behaviour rather than manufacturing a 5xx.
        const reasonLabel = peeked.finishReason || "no-content";
        if (isNoRetryFinish(peeked.finishReason) || isLastModel) {
          log.warn("COMBO", `Model ${modelStr} returned empty (${reasonLabel}) — ${isNoRetryFinish(peeked.finishReason) ? "no-retry class" : "last candidate"}, returning as-is`);
          releaseHeld();
          return peeked.response;
        }

        log.warn("COMBO", `Model ${modelStr} returned empty (${reasonLabel}) — falling through to next candidate`);
        onFailure?.(modelStr);
        // Drain/close the discarded stream in the background so its usage logging still runs.
        discardBody(peeked.response);
        // An empty generation is a failed attempt: same bookkeeping as any other
        // failure (status and message describe the same failure, trail entry, CB2 trace).
        lastError = `empty generation (${reasonLabel})`;
        lastStatus = 502;
        failures.push(`${modelStr}:empty`);
        recordAttemptFailure(usage, result.status, new Error(`2xx rejected: ${lastError}`));
        continue;
      }

      // If the model that failed was the session-sticky model, clear it so next turns re-evaluate
      onFailure?.(modelStr);

      // Extract error info from response
      let errorText = result.statusText || "";
      let retryAfter = null;
      let errorBodyJson = null;
      try {
        const errorBody = await result.clone().json();
        errorBodyJson = errorBody;
        errorText = errorBody?.error?.message || errorBody?.error || errorBody?.message || errorText;
        retryAfter = errorBody?.retryAfter || null;
      } catch {
        // Ignore JSON parse errors
      }

      // Track earliest retryAfter across all combo models
      if (retryAfter && (!earliestRetryAfter || new Date(retryAfter) < new Date(earliestRetryAfter))) {
        earliestRetryAfter = retryAfter;
      }

      // Normalize error text to string (Worker-safe)
      if (typeof errorText !== "string") {
        try { errorText = JSON.stringify(errorText); } catch { errorText = String(errorText); }
      }

      // Check if should fallback to next model
      //
      // `applyCooldownOnly` is deliberately not read at this caller. At ACCOUNT
      // level (auth.js) it means "record the cooldown, do not rotate to a sibling
      // credential". Here `shouldFallback: false` means the opposite — try the next
      // MODEL of the combo — which is target-level orchestration about upstreams,
      // not about credentials, and must not be suppressed by a pooled-throttle
      // signal: the combo's other members are different upstreams entirely.
      // The flag is only ever emitted together with `shouldFallback: false`, never
      // with `true` (invariant documented in checkFallbackError's JSDoc).
      const { provider } = parseModel(modelStr);
      const claudeError = provider === "claude"
        ? classifyClaudeError(result.status, errorText, result.headers)
        : null;
      const { shouldFallback, cooldownMs, requestScoped } = claudeError
        ? {
            shouldFallback: !claudeError.requestScoped,
            cooldownMs: claudeError.cooldownMs || 0,
            requestScoped: claudeError.requestScoped === true,
          }
        : checkFallbackError(result.status, errorText, 0, provider);

      if (requestScoped) {
        // Upstream: a request-scoped 4xx (validation failure, unsupported parameter,
        // context overflow) says this member cannot serve THIS request — not that the
        // credential is unhealthy. Members run on different providers with different
        // validation, so the next member may well serve it. Advance without a
        // cooldown and without waiting; remember the FIRST such failure, which is the
        // actionable answer if no member serves the request.
        log.warn("COMBO", `Model ${modelStr} rejected the request (${result.status}), trying next`, { status: result.status });
        if (!requestScopedFailure) {
          requestScopedFailure = { response: result, status: result.status, body: errorBodyJson, message: errorText || String(result.status) };
        } else {
          discardBody(result);
        }
        lastError = errorText || String(result.status);
        lastStatus = result.status;
        failures.push(`${modelStr}:${result.status}`);
        recordAttemptFailure(usage, result.status);
        continue;
      }

      if (!shouldFallback) {
        // Account-level policy (unchanged): a request-shaped 4xx (400/406/413/422)
        // or a 401 must not lock/cool any account — every account of the same
        // provider would answer the same, and locking them turns one 400 into a
        // self-inflicted combo-wide 503 (RH2).
        // Combo routing, however, is TARGET-level orchestration: a 4xx from ONE
        // upstream (e.g. "Model is unavailable", "insufficient credits") must not
        // take the whole combo down while other members can still serve. Fall
        // through to the next member; the final block pairs the last failure's
        // status with its message and appends the tried-trail.
        log.warn("COMBO", `Model ${modelStr} failed (no account fallback); trying next member`, { status: result.status });
        lastError = errorText || String(result.status);
        lastStatus = result.status;
        failures.push(`${modelStr}:${result.status}`);
        recordAttemptFailure(usage, result.status);
        continue;
      }

      // No wait here: the next attempt goes to a DIFFERENT member, so pausing
      // for this one's cooldown only delayed the answer (the pause used to be
      // up to 5 s on 502/503/504). The cooldown itself is recorded at account
      // level, which is what keeps the next requests off this member.

      // Fallback to next model.
      // Status and message must describe the SAME failure: pinning the status to
      // the first member while the message came from the last one is what made a
      // fully-tried combo look like it died on member 1.
      lastError = errorText || String(result.status);
      lastStatus = result.status;
      failures.push(`${modelStr}:${result.status}`);
      recordAttemptFailure(usage, result.status);
      log.warn("COMBO", `Model ${modelStr} failed, trying next`, { status: result.status });
    } catch (error) {
      // Catch unexpected exceptions to ensure fallback continues
      onFailure?.(modelStr);
      lastError = error.message || String(error);
      lastStatus = 500;
      failures.push(`${modelStr}:threw`);
      recordAttemptFailure(usage, null, error);
      log.warn("COMBO", `Model ${modelStr} threw error, trying next`, { error: lastError });
    }
  }

  // All members soft-missed (e.g. empty web results) with no hard error — return last 2xx.
  if (lastSoftSuccess && lastError == null && !deferUnsupported && !attemptUsage?.parentHasNextMember) {
    log.info("COMBO", "All models soft-missed; returning last success envelope");
    return lastSoftSuccess;
  }
  discardBody(lastSoftSuccess);

  // At least one member rejected the request itself (upstream). Answer with THAT
  // member's own status and body rather than the synthesized envelope below — it
  // names the real cause. Fork: when more than one member was tried, the
  // tried-trail is appended to its message so the fallback stays visible.
  if (requestScopedFailure) {
    const { response, status: rsStatus, body: rsBody, message: rsMessage } = requestScopedFailure;
    log.warn("COMBO", `No model served the request; returning the first request-scoped failure (${rsStatus})`);
    if (failures.length <= 1) return response;
    discardBody(response);
    const trailMsg = `${rsMessage} [tried ${failures.join("; ")}]`;
    const payload = rsBody && typeof rsBody === "object" && rsBody.error && typeof rsBody.error === "object"
      ? { ...rsBody, error: { ...rsBody.error, message: trailMsg } }
      : { error: { message: trailMsg } };
    return new Response(JSON.stringify(payload), {
      status: rsStatus,
      headers: { "Content-Type": "application/json" },
    });
  }

  // All models failed
  // Use 503 (Service Unavailable) rather than 406 (Not Acceptable) — 406 implies
  // the request itself is invalid, but here the providers are simply unavailable
  // or have no active credentials. 503 is more accurate and retryable by clients.
  const allDisabled = lastError && lastError.toLowerCase().includes("no credentials");
  const status = allDisabled ? 503 : (lastStatus || 503);
  // Append the trail when more than one member was tried: the caller can see
  // the fallback really happened, and with which status per member.
  const trail = failures.length > 1 ? ` [tried ${failures.join("; ")}]` : "";
  const msg = (lastError || "All combo models unavailable") + trail;

  if (earliestRetryAfter) {
    const retryHuman = formatRetryAfter(earliestRetryAfter);
    log.warn("COMBO", `All models failed | ${msg} (${retryHuman})`);
    return unavailableResponse(status, msg, earliestRetryAfter, retryHuman);
  }

  log.warn("COMBO", `All models failed | ${msg}`);
  return new Response(
    JSON.stringify({ error: { message: msg } }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

/**
 * Extract assistant text from a non-stream completion across formats
 * (OpenAI chat, Claude messages, Gemini, OpenAI Responses). Returns "" if none.
 * Panel responses are already translated to the client format by chatCore, so the
 * leaf content→string step reuses the translator's own extractTextContent.
 */
function extractPanelText(json) {
  if (!json || typeof json !== "object") return "";

  // OpenAI chat completion
  const choice = json.choices?.[0];
  if (choice) {
    const msg = choice.message ?? choice.delta ?? {};
    const t = extractTextContent(msg.content);
    if (t.trim()) return t;
    if (typeof choice.text === "string" && choice.text.trim()) return choice.text;
  }

  // Claude messages (text blocks share OpenAI's {type:"text"} shape)
  const claudeText = extractTextContent(json.content);
  if (claudeText.trim()) return claudeText;

  // Gemini (parts carry .text without a type discriminator; thought:true parts
  // are the model's reasoning, not its answer)
  const parts = json.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    const t = parts.map((p) => (p?.thought ? "" : p?.text || "")).join("");
    if (t.trim()) return t;
  }

  // OpenAI Responses API — only message items; reasoning items can carry text too
  if (Array.isArray(json.output)) {
    const t = json.output
      .filter((o) => o?.type === "message" || (o?.type === undefined && o?.role === "assistant"))
      .flatMap((o) => (Array.isArray(o.content) ? o.content.map((c) => c?.text || "") : []))
      .join("");
    if (t.trim()) return t;
  }

  return "";
}

/**
 * Append a synthesized user turn to whichever message array the request format uses.
 * Preserves the original conversation + system prompt so the judge has full context.
 */
function appendUserTurn(body, text) {
  const next = { ...body };
  if (Array.isArray(body.messages)) {
    next.messages = [...body.messages, { role: "user", content: text }];
  } else if (Array.isArray(body.input)) {
    next.input = [...body.input, { role: "user", content: text }];
  } else if (Array.isArray(body.contents)) {
    next.contents = [...body.contents, { role: "user", parts: [{ text }] }];
  } else {
    next.messages = [{ role: "user", content: text }];
  }
  return next;
}

/**
 * Build the judge directive. Per OpenRouter's Fusion design, the judge does NOT
 * merge — it analyzes (consensus / contradictions / partial coverage / unique
 * insights / blind spots) then writes one answer grounded in that analysis.
 * ~3/4 of fusion's quality lift comes from this synthesis step.
 *
 * Sources are anonymized ("Source N") so the judge weighs substance, not the
 * reputation of a model brand.
 */
function buildJudgePrompt(answers) {
  const panel = answers
    .map((a, i) => `[Source ${i + 1}]\n${a.text}`)
    .join("\n\n");

  return [
    `You are the JUDGE in a model-fusion panel. ${answers.length} expert models independently answered the user's most recent request. Their responses are below, anonymized by source.`,
    "",
    "Do NOT mention that multiple models were used, and do NOT refer to the sources. Produce ONE authoritative final answer addressed directly to the user.",
    "",
    "First, internally analyze the panel along these dimensions: consensus (points most sources agree on — treat as higher-confidence), contradictions (where they disagree — resolve with your own judgment), partial coverage, unique insights only one source surfaced, and blind spots every source missed. Then write the best possible final answer grounded in that analysis — more complete and correct than any single response, with no filler.",
    "",
    "=== PANEL RESPONSES ===",
    panel,
    "=== END PANEL RESPONSES ===",
    "",
    "Now write the final answer to the user's original request.",
  ].join("\n");
}

// Fusion tuning. Overridable per-combo via settings.comboStrategies[name].
const FUSION_DEFAULTS = {
  minPanel: 2,             // answers needed before stragglers get a grace window
  stragglerGraceMs: 8000,  // wait this long for laggards once quorum is reached
  panelHardTimeoutMs: 90000, // absolute cap so one hung model can't stall forever
};

// Resolve a Response (or {__error}) within ms; the loser keeps running but is ignored.
function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ __timeout: true }), ms);
    Promise.resolve(promise)
      .then((v) => { clearTimeout(t); resolve(v); })
      .catch((e) => { clearTimeout(t); resolve({ __error: e }); });
  });
}

/**
 * Collect panel responses with quorum-grace: as soon as `minPanel` calls succeed,
 * start a short grace timer for the rest, then proceed with whatever arrived. This
 * caps the straggler penalty (the slowest model otherwise dominates wall time) while
 * still preferring a full panel when everyone is fast. Bounded by a hard timeout.
 * Returns a sparse array aligned to `calls` (undefined = not yet / dropped).
 */
function collectPanel(calls, { minPanel, stragglerGraceMs, panelHardTimeoutMs }) {
  return new Promise((resolve) => {
    const out = new Array(calls.length);
    let settled = 0;
    let ok = 0;
    let finished = false;
    let graceTimer = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(hardTimer);
      if (graceTimer) clearTimeout(graceTimer);
      resolve(out);
    };
    const hardTimer = setTimeout(finish, panelHardTimeoutMs);
    calls.forEach((p, i) => {
      Promise.resolve(p)
        .then((v) => { out[i] = v; })
        .catch((e) => { out[i] = { __error: e }; })
        .finally(() => {
          settled++;
          if (out[i] && out[i].ok) ok++;
          if (settled === calls.length) return finish();
          if (ok >= minPanel && !graceTimer) graceTimer = setTimeout(finish, stragglerGraceMs);
        });
    });
  });
}

/**
 * Handle a fusion combo: fan the prompt out to every panel model in parallel,
 * then a judge model synthesizes one final answer from all panel responses.
 *
 * Panel calls are forced non-streaming with tools stripped (the judge needs
 * complete prose to synthesize). The judge call keeps the client's original
 * stream flag + tools, so streaming and downstream tool use still work.
 *
 * Speed: quorum-grace collection caps the straggler penalty. Quality: the judge
 * runs the consensus/contradiction/blind-spot analysis before writing.
 *
 * Degrades gracefully: 0 panel answers -> 503, exactly 1 -> return it directly.
 *
 * @param {Object} options
 * @param {Object} options.body - Request body (client format)
 * @param {string[]} options.models - Panel model strings
 * @param {Function} options.handleSingleModel - (body, modelStr) => Promise<Response>
 * @param {Object} options.log - Logger
 * @param {string} [options.comboName] - Combo name (logging)
 * @param {string} [options.judgeModel] - Judge model; falls back to panel[0]
 * @param {Object} [options.tuning] - Override FUSION_DEFAULTS (minPanel, grace, timeout)
 * @returns {Promise<Response>}
 */
export async function handleFusionChat({ body, models, handleSingleModel, log, comboName, judgeModel, tuning }) {
  const panel = Array.isArray(models) ? models.filter(Boolean) : [];
  if (panel.length === 0) {
    return new Response(
      JSON.stringify({ error: { message: "Fusion combo has no models" } }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  // A single-model fusion has nothing to fuse — just answer directly.
  if (panel.length === 1) {
    return handleSingleModel(body, panel[0]);
  }

  const cfg = { ...FUSION_DEFAULTS, ...(tuning || {}) };
  const minPanel = Math.min(Math.max(2, cfg.minPanel), panel.length);
  const judge = judgeModel && judgeModel.trim() ? judgeModel.trim() : panel[0];
  log.info("FUSION", `Combo "${comboName}" | panel=${panel.length} [${panel.join(", ")}] | judge=${judge} | quorum=${minPanel}`);

  // 1. Fan out to the panel in parallel: non-streaming, tools stripped (we want prose).
  const { tools, tool_choice, stream_options, ...rest } = body;
  // Fusion runs panel models non-streaming; drop stream_options too, or providers
  // like DeepSeek reject it with "stream_options should be set along with stream = true".
  // See issue #3024.
  const panelBody = { ...rest, stream: false };

  // Flatten tool turns to prose so panel models keep context without emitting tool_calls.
  if (Array.isArray(panelBody.messages)) {
    panelBody.messages = flattenToolHistory(panelBody.messages);
  } else if (Array.isArray(panelBody.input)) {
    panelBody.input = flattenToolHistory(panelBody.input);
  }

  const t0 = Date.now();
  const calls = panel.map((m) => withTimeout(handleSingleModel(panelBody, m, true), cfg.panelHardTimeoutMs));
  const settled = await collectPanel(calls, { ...cfg, minPanel });
  log.info("FUSION", `fan-out collected in ${Date.now() - t0}ms`);

  // 2. Collect successful answers.
  const answers = [];
  for (let i = 0; i < settled.length; i++) {
    const res = settled[i];
    const model = panel[i];
    if (!res) { log.warn("FUSION", `Panel ${model} dropped (straggler/timeout)`); continue; }
    if (res.__timeout) { log.warn("FUSION", `Panel ${model} timed out`); continue; }
    if (res.__error) { log.warn("FUSION", `Panel ${model} threw`, { error: res.__error?.message || String(res.__error) }); continue; }
    if (!res.ok) { log.warn("FUSION", `Panel ${model} failed`, { status: res.status }); continue; }
    try {
      const json = await res.clone().json();
      const text = extractPanelText(json);
      if (text) {
        answers.push({ model, text });
        log.info("FUSION", `Panel ${model} ok (${text.length} chars)`);
      } else {
        log.warn("FUSION", `Panel ${model} returned empty content`);
      }
    } catch (e) {
      log.warn("FUSION", `Panel ${model} unparseable`, { error: e.message || String(e) });
    }
  }

  // 3. Degrade gracefully when the panel is too thin to fuse.
  if (answers.length === 0) {
    log.warn("FUSION", "All panel models failed");
    return new Response(
      JSON.stringify({ error: { message: "All fusion panel models failed" } }),
      { status: 503, headers: { "Content-Type": "application/json" } }
    );
  }
  if (answers.length === 1) {
    log.info("FUSION", `Only ${answers[0].model} succeeded — answering directly (no fusion)`);
    return handleSingleModel(body, answers[0].model);
  }

  // 4. Judge analyzes + writes one final answer (streams to client if requested).
  const judgeBody = appendUserTurn(body, buildJudgePrompt(answers));
  log.info("FUSION", `Judging ${answers.length} answers with ${judge}`);
  let judgeError = null;
  try {
    const judged = await handleSingleModel(judgeBody, judge);
    if (judged?.ok !== false) return judged;
    judgeError = `status ${judged.status}`;
  } catch (e) {
    judgeError = e?.message || String(e);
  }

  // The judge prompt is the whole conversation plus every answer, so it is the
  // call most likely to overflow a context window. Don't throw the panel away:
  // answer directly with a panel model that already succeeded (prefer one that
  // is not the failed judge), exactly like the lone-survivor path above.
  const fallback = answers.find((a) => a.model !== judge) || answers[0];
  log.warn("FUSION", `Judge ${judge} failed (${judgeError}) — answering directly with ${fallback.model}`);
  return handleSingleModel(body, fallback.model);
}

export {
  getStickyComboModel,
  setStickyComboModel,
  clearStickyComboSession,
  orderModelsByChoice,
} from "./systemoneRouter.js";
