/**
 * Translator: OpenAI Chat Completions → OpenAI Responses API (response)
 * Converts streaming chunks from Chat Completions to Responses API events
 */
import { register } from "../index.js";
import { FORMATS } from "../formats.js";
import { buildChunk } from "../concerns/chunk.js";
import { buildUsage } from "../concerns/usage.js";
import { fallbackToolCallId } from "../concerns/toolCall.js";
import { RESPONSES_NAMESPACES, RESPONSES_TOOL } from "../schema/blocks.js";
import { reasoningDelta, extractReasoningText, normalizeResponsesPhase, isResponsesCommentaryPhase } from "../concerns/reasoning.js";
import { ROLE, OPENAI_BLOCK, RESPONSES_ITEM, OPENAI_FINISH, MODEL_FALLBACK, RESPONSES_STATUS, RESPONSES_INCOMPLETE_FINISH } from "../schema/index.js";
import { HTTP_STATUS } from "../../config/runtimeConfig.js";

/**
 * Translate OpenAI chunk to Responses API events
 * @returns {Array} Array of events with { event, data } structure
 */
// Upstream Chat Completions usage -> Responses API usage shape.
// Without this, /v1/responses never reports usage: Responses clients (Codex CLI)
// keep their "context used" gauge pinned at 0 and never auto-compact, so a long
// session grows until the upstream context limit rejects it (9router issue #3432).
//
// Note this is stored under state.responsesUsage, NOT state.usage: state.usage is
// owned by the stream layer, which fills it with normalizeUsage()-shaped counts
// (prompt_tokens/prompt_tokens_details) and hands it to finalizeStream() for
// logging and cost accounting. Overwriting it with this shape silently drops
// cached/reasoning tokens from those stats.
function toResponsesUsage(usage) {
  if (!usage || typeof usage !== "object") return null;

  const inputTokens = [usage.input_tokens, usage.prompt_tokens].find(Number.isInteger);
  const outputTokens = [usage.output_tokens, usage.completion_tokens].find(Number.isInteger);
  // Some upstreams attach zeroed placeholders to every chunk. Wait for real counts
  // so response.completed cannot freeze the placeholder before the usage trailer.
  if (inputTokens === undefined || outputTokens === undefined || inputTokens + outputTokens <= 0) {
    return null;
  }
  const responseUsage = {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens
  };
  const cachedTokens = [usage.input_tokens_details?.cached_tokens, usage.prompt_tokens_details?.cached_tokens].find(Number.isInteger);
  const reasoningTokens = [usage.output_tokens_details?.reasoning_tokens, usage.completion_tokens_details?.reasoning_tokens].find(Number.isInteger);
  if (Number.isInteger(cachedTokens)) responseUsage.input_tokens_details = { cached_tokens: cachedTokens };
  if (Number.isInteger(reasoningTokens)) responseUsage.output_tokens_details = { reasoning_tokens: reasoningTokens };

  return responseUsage;
}

export function openaiToOpenAIResponsesResponse(chunk, state) {
  if (!chunk) {
    return flushEvents(state);
  }

  // Capture usage before the choices guard: OpenAI may send it in a trailer
  // whose choices array is empty.
  const responseUsage = toResponsesUsage(chunk.usage);
  if (responseUsage) state.responsesUsage = responseUsage;

  if (!chunk.choices?.length) {
    return state.completionPending && state.responsesUsage ? flushEvents(state) : [];
  }

  const events = [];
  const nextSeq = () => ++state.seq;
  
  const emit = (eventType, data) => {
    data.sequence_number = nextSeq();
    events.push({ event: eventType, data });
  };

  const choice = chunk.choices[0];
  const idx = choice.index || 0;
  const delta = choice.delta || {};

  // Emit initial events
  if (!state.started) {
    state.started = true;
    state.responseId = chunk.id ? `resp_${chunk.id}` : state.responseId;
    
    emit("response.created", {
      type: "response.created",
      response: {
        id: state.responseId,
        object: "response",
        created_at: state.created,
        status: "in_progress",
        background: false,
        error: null,
        output: []
      }
    });

    emit("response.in_progress", {
      type: "response.in_progress",
      response: {
        id: state.responseId,
        object: "response",
        created_at: state.created,
        status: "in_progress"
      }
    });
  }

  // Handle reasoning across vendor shapes (reasoning_content / reasoning / reasoning_details)
  const reasoningText = extractReasoningText(delta);
  if (reasoningText) {
    startReasoning(state, emit, idx);
    emitReasoningDelta(state, emit, reasoningText);
  }

  // Handle text content
  if (delta.content) {
    let content = delta.content;

    if (content.includes("<think>")) {
      state.inThinking = true;
      content = content.replace("<think>", "");
      startReasoning(state, emit, idx);
    }

    if (content.includes("</think>")) {
      const parts = content.split("</think>");
      const thinkPart = parts[0];
      const textPart = parts.slice(1).join("</think>");
      if (thinkPart) emitReasoningDelta(state, emit, thinkPart);
      closeReasoning(state, emit);
      state.inThinking = false;
      content = textPart;
    }

    if (state.inThinking && content) {
      emitReasoningDelta(state, emit, content);
      return events;
    }

    if (content) {
      // The answer starts, so thinking is over. Upstreams that send reasoning via
      // reasoning_content never emit "</think>", so close it here rather than at finish.
      closeReasoning(state, emit);
      emitTextContent(state, emit, idx, content);
    }
  }

  // Handle tool_calls (empty array is truthy; require a real call)
  if (delta.tool_calls && delta.tool_calls.length) {
    closeReasoning(state, emit);
    closeMessage(state, emit, idx);
    for (const tc of delta.tool_calls) {
      emitToolCall(state, emit, tc);
    }
  }

  // Handle finish_reason
  if (choice.finish_reason) {
    for (const i in state.msgItemAdded) closeMessage(state, emit, i);
    closeReasoning(state, emit);
    for (const i in state.funcCallIds) closeToolCall(state, emit, i);
    // Upstreams report usage either on the finish chunk itself or on a trailing chunk
    // whose `choices` array is empty (OpenAI does the latter). Emitting
    // response.completed here would freeze the payload before that trailing chunk is
    // parsed, so when usage is not known yet we leave completion to flushEvents(),
    // which runs once the upstream stream ends and by then has seen every chunk.
    //
    // That only holds on the direct openai:openai-responses route. When this converter
    // runs as the second hop of a pivot (Claude/Gemini/Kiro upstream), translateResponse()
    // drops the terminal null chunk before reaching us — the first hop returns null for
    // it, leaving nothing to iterate — so flushEvents() is never called and deferring
    // would swallow the terminal event entirely. Keep the old behaviour there.
    const flushReachesUs = state.targetFormat === FORMATS.OPENAI;
    if (state.responsesUsage || !flushReachesUs) sendCompleted(state, emit);
    else state.completionPending = true;
  }

  return events;
}

// Helper functions
function startReasoning(state, emit, idx) {
  if (!state.reasoningId) {
    state.reasoningId = `rs_${state.responseId}_${idx}`;
    state.reasoningIndex = idx;
    
    emit("response.output_item.added", {
      type: "response.output_item.added",
      output_index: idx,
      item: { id: state.reasoningId, type: RESPONSES_ITEM.REASONING, summary: [] }
    });

    emit("response.reasoning_summary_part.added", {
      type: "response.reasoning_summary_part.added",
      item_id: state.reasoningId,
      output_index: idx,
      summary_index: 0,
      part: { type: RESPONSES_ITEM.SUMMARY_TEXT, text: "" }
    });
    state.reasoningPartAdded = true;
  }
}

function emitReasoningDelta(state, emit, text) {
  if (!text) return;
  state.reasoningBuf += text;
  emit("response.reasoning_summary_text.delta", {
    type: "response.reasoning_summary_text.delta",
    item_id: state.reasoningId,
    output_index: state.reasoningIndex,
    summary_index: 0,
    delta: text
  });
}

function closeReasoning(state, emit) {
  if (state.reasoningId && !state.reasoningDone) {
    state.reasoningDone = true;
    
    emit("response.reasoning_summary_text.done", {
      type: "response.reasoning_summary_text.done",
      item_id: state.reasoningId,
      output_index: state.reasoningIndex,
      summary_index: 0,
      text: state.reasoningBuf
    });

    emit("response.reasoning_summary_part.done", {
      type: "response.reasoning_summary_part.done",
      item_id: state.reasoningId,
      output_index: state.reasoningIndex,
      summary_index: 0,
      part: { type: RESPONSES_ITEM.SUMMARY_TEXT, text: state.reasoningBuf }
    });

    const item = {
      id: state.reasoningId,
      type: RESPONSES_ITEM.REASONING,
      summary: [{ type: RESPONSES_ITEM.SUMMARY_TEXT, text: state.reasoningBuf }]
    };

    emit("response.output_item.done", {
      type: "response.output_item.done",
      output_index: state.reasoningIndex,
      item
    });

    recordCompletedOutputItem(state, state.reasoningIndex, item);
  }
}

function emitTextContent(state, emit, idx, content) {
  if (!state.msgItemAdded[idx]) {
    state.msgItemAdded[idx] = true;
    const msgId = `msg_${state.responseId}_${idx}`;
    
    emit("response.output_item.added", {
      type: "response.output_item.added",
      output_index: idx,
      item: { id: msgId, type: RESPONSES_ITEM.MESSAGE, content: [], role: ROLE.ASSISTANT }
    });
  }

  if (!state.msgContentAdded[idx]) {
    state.msgContentAdded[idx] = true;
    
    emit("response.content_part.added", {
      type: "response.content_part.added",
      item_id: `msg_${state.responseId}_${idx}`,
      output_index: idx,
      content_index: 0,
      part: { type: RESPONSES_ITEM.OUTPUT_TEXT, annotations: [], logprobs: [], text: "" }
    });
  }

  emit("response.output_text.delta", {
    type: "response.output_text.delta",
    item_id: `msg_${state.responseId}_${idx}`,
    output_index: idx,
    content_index: 0,
    delta: content,
    logprobs: []
  });

  if (!state.msgTextBuf[idx]) state.msgTextBuf[idx] = "";
  state.msgTextBuf[idx] += content;
}

function closeMessage(state, emit, idx) {
  if (state.msgItemAdded[idx] && !state.msgItemDone[idx]) {
    state.msgItemDone[idx] = true;
    const fullText = state.msgTextBuf[idx] || "";
    const msgId = `msg_${state.responseId}_${idx}`;

    emit("response.output_text.done", {
      type: "response.output_text.done",
      item_id: msgId,
      output_index: parseInt(idx),
      content_index: 0,
      text: fullText,
      logprobs: []
    });

    emit("response.content_part.done", {
      type: "response.content_part.done",
      item_id: msgId,
      output_index: parseInt(idx),
      content_index: 0,
      part: { type: RESPONSES_ITEM.OUTPUT_TEXT, annotations: [], logprobs: [], text: fullText }
    });

    const item = {
      id: msgId,
      type: RESPONSES_ITEM.MESSAGE,
      content: [{ type: RESPONSES_ITEM.OUTPUT_TEXT, annotations: [], logprobs: [], text: fullText }],
      role: ROLE.ASSISTANT
    };

    emit("response.output_item.done", {
      type: "response.output_item.done",
      output_index: parseInt(idx),
      item
    });

    recordCompletedOutputItem(state, parseInt(idx), item);
  }
}

function extractCustomToolInput(value) {
  if (typeof value !== "string") return typeof value?.input === "string" ? value.input : JSON.stringify(value ?? {});
  if (!value) return value;
  try {
    const parsed = JSON.parse(value);
    return typeof parsed?.input === "string" ? parsed.input : value;
  } catch {
    return value;
  }
}

function responsesToolCall(callId, name, args, customToolNames, toolNameMap) {
  const identity = toolNameMap?.get(RESPONSES_NAMESPACES)?.get(name);
  const custom = identity ? identity.type === RESPONSES_TOOL.CUSTOM : customToolNames?.has(name);
  return {
    type: custom ? RESPONSES_ITEM.CUSTOM_TOOL_CALL : RESPONSES_ITEM.FUNCTION_CALL,
    id: `${custom ? "ctc" : "fc"}_${callId}`,
    call_id: callId,
    name: identity?.name ?? name,
    ...(identity && { namespace: identity.namespace }),
    ...(custom
      ? { input: extractCustomToolInput(args) }
      : { arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) }),
  };
}

export function responsesToolCalls(calls, customToolNames, toolNameMap) {
  if (!Array.isArray(calls) || !calls.length) return [];
  const custom = Array.isArray(customToolNames) ? new Set(customToolNames) : customToolNames;
  return calls.map(call => {
    const fn = call.function || {};
    const name = toolNameMap?.get(fn.name) || fn.name || "";
    return responsesToolCall(call.id || "", name, fn.arguments, custom, toolNameMap);
  });
}

function startToolCall(state, emit, idx) {
  const callId = state.funcCallIds[idx];
  const name = state.funcNames[idx];
  if (state.funcItemAdded[idx] || !callId || !name) return;
  const item = responsesToolCall(callId, name, "", state.customToolNames, state.toolNameMap);
  state.funcItemAdded[idx] = item.type;
  emit("response.output_item.added", {
    type: "response.output_item.added", output_index: Number(idx), item,
  });
  if (state.funcArgsBuf[idx] && item.type === RESPONSES_ITEM.FUNCTION_CALL) {
    emit("response.function_call_arguments.delta", {
      type: "response.function_call_arguments.delta", item_id: item.id,
      output_index: Number(idx), delta: state.funcArgsBuf[idx],
    });
  }
}

function emitToolCall(state, emit, tc) {
  const tcIdx = tc.index ?? 0;
  const newCallId = tc.id;
  const funcName = tc.function?.name;
  const grouped = state.toolNameMap?.has(RESPONSES_NAMESPACES);

  if (funcName && !state.funcItemAdded[tcIdx]) {
    const previous = state.funcNames[tcIdx] || "";
    state.funcNames[tcIdx] = grouped ? previous + funcName : funcName;
  }
  if (newCallId) state.funcCallIds[tcIdx] = newCallId;
  // Upstreams (vLLM/compat gateways) may omit the id on every fragment. Mint a
  // stable id for this index so the item is announced and closeToolCall() can
  // emit it; otherwise the call vanished from response.completed entirely.
  if (!state.funcCallIds[tcIdx]) state.funcCallIds[tcIdx] = fallbackToolCallId(tcIdx);

  // Allow fragmented aliases to finish before committing to a tool type.
  if (!grouped || tc.function?.arguments || state.funcArgsBuf[tcIdx]) {
    startToolCall(state, emit, tcIdx);
  }

  if (!state.funcArgsBuf[tcIdx]) state.funcArgsBuf[tcIdx] = "";

  if (tc.function?.arguments) {
    const refCallId = state.funcCallIds[tcIdx];
    if (state.funcItemAdded[tcIdx] === RESPONSES_ITEM.FUNCTION_CALL && refCallId) {
      emit("response.function_call_arguments.delta", {
        type: "response.function_call_arguments.delta",
        item_id: `fc_${refCallId}`,
        output_index: tcIdx,
        delta: tc.function.arguments
      });
    }
    // Custom input is emitted once at close, after the Chat JSON wrapper can be
    // parsed and unwrapped. Streaming the raw JSON fragments would expose
    // {"input":"..."} instead of the freeform program Codex expects.
    state.funcArgsBuf[tcIdx] += tc.function.arguments;
  }
}

function closeToolCall(state, emit, idx) {
  const callId = state.funcCallIds[idx];
  if (callId && !state.funcItemDone[idx]) {
    startToolCall(state, emit, idx);
    const args = state.funcArgsBuf[idx] || "{}";
    const item = responsesToolCall(callId, state.funcNames[idx] || "", args, state.customToolNames, state.toolNameMap);

    if (item.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL) {
      const input = item.input;
      emit("response.custom_tool_call_input.delta", {
        type: "response.custom_tool_call_input.delta",
        item_id: `ctc_${callId}`,
        output_index: parseInt(idx),
        delta: input
      });
      emit("response.custom_tool_call_input.done", {
        type: "response.custom_tool_call_input.done",
        item_id: `ctc_${callId}`,
        output_index: parseInt(idx),
        input
      });
    } else {
      emit("response.function_call_arguments.done", {
        type: "response.function_call_arguments.done",
        item_id: `fc_${callId}`,
        output_index: parseInt(idx),
        arguments: args
      });
    }

    emit("response.output_item.done", {
      type: "response.output_item.done",
      output_index: parseInt(idx),
      item
    });

    recordCompletedOutputItem(state, parseInt(idx), item);

    state.funcItemDone[idx] = true;
    state.funcArgsDone[idx] = true;
  }
}

// response.completed carries the finished Response object, so response.output has
// to repeat the items already delivered in response.output_item.done. Clients that
// build their final result from the terminal event (GitHub Copilot CLI, the OpenAI
// SDK "final response" helpers) otherwise treat the turn as empty even though the
// text was streamed - see issue #4307.
//
// Keyed by output_index so a repeated close overwrites rather than duplicating the
// item, and ordered by output_index so response.output matches the order the items
// were emitted in. Lazily created because stream.js can hand us a state it built
// itself rather than one from initState().
function recordCompletedOutputItem(state, outputIndex, item) {
  state.completedOutputItems ??= new Map();
  const index = Number.isInteger(outputIndex) ? outputIndex : Number.parseInt(outputIndex, 10) || 0;
  state.completedOutputItems.set(index, item);
}

function collectCompletedOutputItems(state) {
  const recorded = state.completedOutputItems;
  if (!(recorded instanceof Map) || recorded.size === 0) return [];
  return [...recorded.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([, item]) => item);
}

function sendCompleted(state, emit) {
  if (!state.completedSent) {
    state.completedSent = true;
    emit("response.completed", {
      type: "response.completed",
      response: {
        id: state.responseId,
        object: "response",
        created_at: state.created,
        status: "completed",
        background: false,
        error: null,
        output: collectCompletedOutputItems(state),
        ...(state.responsesUsage ? { usage: state.responsesUsage } : {})
      }
    });
  }
}

function flushEvents(state) {
  if (state.completedSent) return [];
  
  const events = [];
  const nextSeq = () => ++state.seq;
  const emit = (eventType, data) => {
    data.sequence_number = nextSeq();
    events.push({ event: eventType, data });
  };

  for (const i in state.msgItemAdded) closeMessage(state, emit, i);
  closeReasoning(state, emit);
  for (const i in state.funcCallIds) closeToolCall(state, emit, i);
  sendCompleted(state, emit);
  
  return events;
}

// currentToolCallId is intentionally sticky for the current turn so flush/completion
// can still finalize as tool_calls even if the tool call was emitted before stream end.
//
// When commentary->reasoning routing is opted in (for OpenAI Chat Completions clients
// with thinking-only recovery such as Hermes — never Claude /v1/messages or generic
// Chat clients) and a turn emitted only phase:"commentary"/"analysis" (or reasoning_content)
// with no final_answer and no tool_calls while upstream reported status:"completed", we keep
// finish_reason:"stop" (never synthesizing "length"):
//   - Thinking-only recovery clients (Hermes) recognize (finish_reason:"stop", empty content,
//     non-empty reasoning_content) as an incomplete turn and nudge completion without disabling
//     reasoning or printing false max-token warnings (whereas "length" triggers truncation
//     recovery that disables reasoning and injects a prose continuation).
//   - Opted-in Responses streams mark their Response for emptyFailover.js so combo peek
//     treats reasoning_content as deliverable output and commits immediately instead of holding
//     for EMPTY_PEEK_DEADLINE_MS (45s) or failing over mid-session.
//   - Streaming vs buffered trade-off: streaming routes opted-in commentary deltas into
//     reasoning_content immediately as they arrive (zero TTFT buffering penalty, matching
//     Hermes's native Codex Responses adapter), whereas buffered sseToJsonHandler inspects
//     the completed output[] and keeps commentary visible whenever tool_calls are present.
//   - Pivoted Claude/Gemini clients never opt into commentary->reasoning and never get
//     synthetic "length" for completed turns; only response.incomplete maps to "length".
function computeFinishReason(state) {
   return state.toolCallIndex > 0 || state.currentToolCallId
    ? OPENAI_FINISH.TOOL_CALLS
    : OPENAI_FINISH.STOP;
}

function findToolChatIndex(state, item, dataItemId) {
  if (!state.respToolChatIndex) return undefined;
  if (item?.id && state.respToolChatIndex.has(item.id)) return state.respToolChatIndex.get(item.id);
  if (dataItemId && state.respToolChatIndex.has(dataItemId)) return state.respToolChatIndex.get(dataItemId);
  if (item?.call_id && state.respToolChatIndex.has(item.call_id)) return state.respToolChatIndex.get(item.call_id);
  return undefined;
}

function registerToolChatIndex(state, idx, item, dataItemId, callId) {
  state.respToolChatIndex ??= new Map();
  if (item?.id) state.respToolChatIndex.set(item.id, idx);
  if (dataItemId) state.respToolChatIndex.set(dataItemId, idx);
  if (item?.call_id) state.respToolChatIndex.set(item.call_id, idx);
  if (callId) state.respToolChatIndex.set(callId, idx);
}

/**
 * Record the normalized message `phase` by item_id and output_index so subsequent
 * output_text deltas and item completions route commentary/analysis to reasoning_content.
 */
function recordMessagePhase(state, item, dataItemId, outputIndex) {
  const phase = normalizeResponsesPhase(item?.phase);
  state.respMessagePhase ??= new Map();
  state.respOutputIndexPhase ??= new Map();
  if (item?.id) state.respMessagePhase.set(item.id, phase);
  if (dataItemId) state.respMessagePhase.set(dataItemId, phase);
  if (Number.isInteger(outputIndex)) state.respOutputIndexPhase.set(outputIndex, phase);
  return phase;
}

/**
 * Resolve the active phase for a `response.output_text.delta` event.
 */
function resolveDeltaMessagePhase(state, data) {
  const direct = normalizeResponsesPhase(data?.phase);
  if (direct !== null) return direct;
  if (data?.item_id && state.respMessagePhase?.has(data.item_id)) {
    return state.respMessagePhase.get(data.item_id);
  }
  if (Number.isInteger(data?.output_index) && state.respOutputIndexPhase?.has(data.output_index)) {
    return state.respOutputIndexPhase.get(data.output_index);
  }
  if (!data?.item_id || data.item_id === state.respActiveMessageItemId) {
    return state.respActiveMessagePhase ?? null;
  }
  return null;
}

/**
 * Resolve the phase of a completed message item without consulting active-stream fallback,
 * preventing stale phase bleed onto phaseless items in `response.completed.output`.
 */
function resolveCompletedMessagePhase(state, item, outputIndex = undefined) {
  const direct = normalizeResponsesPhase(item?.phase);
  if (direct !== null) return direct;
  if (item?.id && state.respMessagePhase?.has(item.id)) {
    return state.respMessagePhase.get(item.id);
  }
  if (Number.isInteger(outputIndex) && state.respOutputIndexPhase?.has(outputIndex)) {
    return state.respOutputIndexPhase.get(outputIndex);
  }
  return null;
}

/**
 * Emit a streamed `reasoning_content` chunk while inserting a `\n\n` boundary whenever
 * consecutive reasoning chunks come from distinct logical blocks (e.g., a reasoning summary
 * followed by a commentary message, or two separate commentary messages).
 */
function emitReasoningChunk(state, text, blockKey) {
  let out = text;
  if (
    state.respReasoningEmitted &&
    state.respLastReasoningBlockKey &&
    state.respLastReasoningBlockKey !== blockKey &&
    !state.respReasoningEndsWithNewline &&
    !out.startsWith("\n")
  ) {
    out = `\n\n${out}`;
  }
  state.respReasoningEmitted = true;
  state.respLastReasoningBlockKey = blockKey;
  state.respReasoningEndsWithNewline = out.endsWith("\n");
  return buildChunk(
    { id: state.chatId, created: state.created, model: state.model || MODEL_FALLBACK },
    reasoningDelta(out)
  );
}

function recoverOutputItem(item, state, outputIndex = undefined) {
  if (!item || typeof item !== "object") return [];
  const chunks = [];

  // Message item
  if (item.type === RESPONSES_ITEM.MESSAGE || item.type === "message") {
    state.respTextItems ??= new Set();
    if (state.respTextAnonymous) return [];
    if (item.id && state.respTextItems.has(item.id)) return [];

    const itemPhase = resolveCompletedMessagePhase(state, item, outputIndex);
    const isCommentary = Boolean(state.routeResponsesCommentaryToReasoning) && isResponsesCommentaryPhase(itemPhase);

    let text = "";
    if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (!part || typeof part !== "object") continue;
        if (part.type === RESPONSES_ITEM.OUTPUT_TEXT || part.type === "output_text") {
          if (typeof part.text === "string") {
            text += part.text;
          }
        }
      }
    }

    if (item.id) {
      state.respTextItems.add(item.id);
    } else {
      // No id to correlate: the same text can arrive in output_item.done and again in
      // response.completed, while distinct id-less messages (and commentary vs final_answer)
      // must all be kept.
      state.respAnonymousTexts ??= new Set();
      const anonKey = `${isCommentary ? "commentary" : "content"}:${text}`;
      if (state.respAnonymousTexts.has(anonKey)) return [];
      state.respAnonymousTexts.add(anonKey);
    }

    if (text) {
      if (isCommentary) {
        const blockKey = `commentary:${item.id ?? (Number.isInteger(outputIndex) ? `idx:${outputIndex}` : `rec:${state.respReasoningBlockSeq = (state.respReasoningBlockSeq || 0) + 1}`)}`;
        chunks.push(emitReasoningChunk(state, text, blockKey));
      } else {
        chunks.push(
          buildChunk(
            { id: state.chatId, created: state.created, model: state.model || MODEL_FALLBACK },
            { content: text }
          )
        );
      }
    }
    return chunks;
  }

  // Tool items: function_call or custom_tool_call
  if (
    item.type === RESPONSES_ITEM.FUNCTION_CALL ||
    item.type === "function_call" ||
    item.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL ||
    item.type === "custom_tool_call"
  ) {
    state.respToolChatIndex ??= new Map();
    state.respToolArgsEmitted ??= new Set();

    const isCustom = item.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL || item.type === "custom_tool_call";
    const rawArgs = isCustom
      ? (item.input !== undefined
          ? (typeof item.input === "string" ? item.input : JSON.stringify(item.input))
          : (typeof item.arguments === "string" ? item.arguments : "{}"))
      : (typeof item.arguments === "string" ? item.arguments : "{}");

    const idx = findToolChatIndex(state, item);
    if (idx !== undefined) {
      registerToolChatIndex(state, idx, item);
      if (!state.respToolArgsEmitted.has(idx) && rawArgs) {
        state.respToolArgsEmitted.add(idx);
        chunks.push(
          buildChunk(
            { id: state.chatId, created: state.created, model: state.model || MODEL_FALLBACK },
            { tool_calls: [{ index: idx, function: { arguments: rawArgs } }] }
          )
        );
      }
    } else {
      const callId = item.call_id || fallbackToolCallId();
      state.currentToolCallId = callId;
      const newIdx = state.toolCallIndex++;
      registerToolChatIndex(state, newIdx, item, undefined, callId);
      state.respToolArgsEmitted.add(newIdx);

      chunks.push(
        buildChunk(
          { id: state.chatId, created: state.created, model: state.model || MODEL_FALLBACK },
          {
            tool_calls: [{
              index: newIdx,
              id: callId,
              type: OPENAI_BLOCK.FUNCTION,
              function: { name: item.name || "", arguments: rawArgs }
            }]
          }
        )
      );
    }
    return chunks;
  }

  return chunks;
}

/**
 * Translate OpenAI Responses API chunk to OpenAI Chat Completions format
 * This is for when Codex returns data and we need to send it to an OpenAI-compatible client
 */
export function openaiResponsesToOpenAIResponse(chunk, state) {
  if (!chunk) {
    // Flush: send final chunk with finish_reason
    if (state.finishReasonSent || !state.started) return null;

    if (!state.respTerminalSeen) {
      state.streamError = {
        status: HTTP_STATUS.BAD_GATEWAY,
        message: "stream closed before response.completed",
      };
      state.finishReasonSent = true;
      return null;
    }

    const finishReason = computeFinishReason(state);

    state.finishReasonSent = true;
    state.finishReason = finishReason;

    const finalChunk = buildChunk(
      { id: state.chatId || `chatcmpl-${Date.now()}`, created: state.created || Math.floor(Date.now() / 1000), model: state.model || MODEL_FALLBACK },
      {},
      finishReason
    );

    if (state.usage && typeof state.usage === "object") {
      finalChunk.usage = state.usage;
    }

    return finalChunk;
  }

  // Handle different event types from Responses API
  const eventType = chunk.type || chunk.event;
  const data = chunk.data || chunk;

  // Initialize state
  if (!state.started) {
    state.started = true;
    state.chatId = `chatcmpl-${Date.now()}`;
    state.created = Math.floor(Date.now() / 1000);
    state.toolCallIndex = 0;
    state.currentToolCallId = null;
    // item_id → chat tool_calls index. Deltas carry item_id; keying on it (not
    // stream position) keeps parallel calls separate when upstream emits all
    // output_item.added events before any done/delta. Lazily created so callers
    // that build their own state object (stream.js) need no changes.
    state.respToolChatIndex ??= new Map();
    // Indices that already received argument deltas (guards done-with-args).
    state.respToolArgsEmitted ??= new Set();
  }

  // Text content delta
  if (eventType === "response.output_text.delta") {
    const delta = data.delta || "";
    if (!delta) return null;

    state.respTextItems ??= new Set();
    if (data.item_id) {
      state.respTextItems.add(data.item_id);
    } else {
      state.respTextAnonymous = true;
    }

    const phase = resolveDeltaMessagePhase(state, data);
    if (state.routeResponsesCommentaryToReasoning && isResponsesCommentaryPhase(phase)) {
      const blockKey = `commentary:${data.item_id ?? state.respActiveMessageItemId ?? (Number.isInteger(data.output_index) ? `idx:${data.output_index}` : `seq:${state.respMessageSeq || 0}`)}`;
      return emitReasoningChunk(state, delta, blockKey);
    }
    return buildChunk(
      { id: state.chatId, created: state.created, model: state.model || MODEL_FALLBACK },
      { content: delta }
    );
  }

  // Text content done (ignore, we handle via delta)
  if (eventType === "response.output_text.done") {
    return null;
  }

  // Track message item phase on output_item.added; clear active-message phase when any
  // non-message item starts so stale commentary phase cannot leak onto later phaseless text.
  if (eventType === "response.output_item.added") {
    if (data.item?.type === RESPONSES_ITEM.MESSAGE || data.item?.type === "message") {
      state.respMessageSeq = (state.respMessageSeq || 0) + 1;
      const phase = recordMessagePhase(state, data.item, data.item_id, data.output_index);
      state.respActiveMessagePhase = phase;
      state.respActiveMessageItemId = data.item.id || data.item_id || null;
      return null;
    }
    state.respActiveMessagePhase = null;
    state.respActiveMessageItemId = null;
  }

  // Function call started (standard function_call or custom_tool_call).
  // Index is assigned here (not on done): attributing deltas by stream position
  // merges parallel calls into index 0 whenever upstream emits all addeds
  // before dones — the client then concatenates N JSON payloads into one
  // tool input and fails validation. The server item id is the correlator.
  if (eventType === "response.output_item.added" && (data.item?.type === RESPONSES_ITEM.FUNCTION_CALL || data.item?.type === "custom_tool_call")) {
    const item = data.item;
    state.currentToolCallId = item.call_id || fallbackToolCallId();
    let idx = findToolChatIndex(state, item, data.item_id);
    if (idx === undefined) {
      idx = state.toolCallIndex++;
    }
    registerToolChatIndex(state, idx, item, data.item_id, state.currentToolCallId);

    return buildChunk(
      { id: state.chatId, created: state.created, model: state.model || MODEL_FALLBACK },
      {
        tool_calls: [{
          index: idx,
          id: state.currentToolCallId,
          type: OPENAI_BLOCK.FUNCTION,
          function: { name: item.name || "", arguments: "" }
        }]
      }
    );
  }

  // Function call arguments delta (standard or custom_tool_call variant).
  // Routed by item_id so interleaved parallel fragments stay on their own call.
  if (eventType === "response.function_call_arguments.delta" || eventType === "response.custom_tool_call_input.delta") {
    const argsDelta = data.delta || "";
    if (!argsDelta) return null;

    const known = findToolChatIndex(state, null, data.item_id);
    const idx = known ?? Math.max(0, (state.toolCallIndex || 1) - 1);
    state.respToolArgsEmitted ??= new Set();
    state.respToolArgsEmitted.add(idx);
    return buildChunk(
      { id: state.chatId, created: state.created, model: state.model || MODEL_FALLBACK },
      { tool_calls: [{ index: idx, function: { arguments: argsDelta } }] }
    );
  }

  // Message done (standard message output_item.done).
  // Edge case (A-6): if an upstream omits `phase` on output_item.added and output_text.delta
  // and only sets `phase: "commentary"` here in output_item.done, those earlier deltas were
  // already streamed as `content` (without buffering every message item) and recoverOutputItem
  // deduplicates via respTextItems, so late-only phase metadata only routes items without deltas.
  if (eventType === "response.output_item.done" && (data.item?.type === RESPONSES_ITEM.MESSAGE || data.item?.type === "message")) {
    if (data.item.phase !== undefined) {
      recordMessagePhase(state, data.item, data.item_id, data.output_index);
    }
    const recovered = recoverOutputItem(data.item, state, data.output_index);
    if (!data.item.id || data.item.id === state.respActiveMessageItemId) {
      state.respActiveMessagePhase = null;
      state.respActiveMessageItemId = null;
    }
    if (recovered.length > 0) {
      return recovered.length === 1 ? recovered[0] : recovered;
    }
    return null;
  }

  // Function call done (standard or custom_tool_call variant).
  if (eventType === "response.output_item.done" && (data.item?.type === RESPONSES_ITEM.FUNCTION_CALL || data.item?.type === "custom_tool_call")) {
    let knownIdx = findToolChatIndex(state, data.item, data.item_id);
    // An item with no id and no name cannot start a call: it closes the current one.
    if (knownIdx === undefined && !data.item.name && state.toolCallIndex > 0) {
      knownIdx = state.toolCallIndex - 1;
    }
    if (knownIdx === undefined) {
      const recovered = recoverOutputItem(data.item, state);
      if (recovered.length > 0) {
        return recovered.length === 1 ? recovered[0] : recovered;
      }
      return null;
    }

    registerToolChatIndex(state, knownIdx, data.item, data.item_id);
    const fullArgs = data.item?.arguments;
    if (typeof fullArgs === "string" && fullArgs) {
      state.respToolArgsEmitted ??= new Set();
      if (!state.respToolArgsEmitted.has(knownIdx)) {
        state.respToolArgsEmitted.add(knownIdx);
        return buildChunk(
          { id: state.chatId, created: state.created, model: state.model || MODEL_FALLBACK },
          { tool_calls: [{ index: knownIdx, function: { arguments: fullArgs } }] }
        );
      }
    }
    return null;
  }

  // Response completed / done / incomplete
  if (eventType === "response.completed" || eventType === "response.done" || eventType === "response.incomplete") {
    state.respTerminalSeen = true;

    const status = data.response?.status || (eventType === "response.incomplete" ? RESPONSES_STATUS.INCOMPLETE : RESPONSES_STATUS.COMPLETED);

    if (status === RESPONSES_STATUS.FAILED) {
      if (state.finishReasonSent || state.streamError) return null;
      const error = data.error || data.response?.error;
      const message = error?.message || (typeof error === "string" ? error : null) || "Upstream response failed";
      state.streamError = { status: HTTP_STATUS.BAD_GATEWAY, message };
      state.error = error;
      state.finishReasonSent = true;
      return null;
    }

    state.respActiveMessagePhase = null;
    state.respActiveMessageItemId = null;
    const recovered = [];
    if (Array.isArray(data.response?.output)) {
      for (const item of data.response.output) {
        const rec = recoverOutputItem(item, state);
        if (rec.length > 0) recovered.push(...rec);
      }
    }

    // Extract usage from response event
    const responseUsage = data.response?.usage;
    if (responseUsage && typeof responseUsage === "object") {
      const inputTokens = responseUsage.input_tokens || responseUsage.prompt_tokens || 0;
      const outputTokens = responseUsage.output_tokens || responseUsage.completion_tokens || 0;
      // OpenAI Responses API: input_tokens already includes cached_tokens
      // Cache info is in input_tokens_details.cached_tokens
      const cacheReadTokens = responseUsage.input_tokens_details?.cached_tokens || responseUsage.cache_read_input_tokens || 0;
      
      state.usage = buildUsage({ promptTokens: inputTokens, completionTokens: outputTokens, totalTokens: inputTokens + outputTokens, cachedTokens: cacheReadTokens });
    }
    
    if (!state.finishReasonSent) {
      let finishReason;
      if (status === RESPONSES_STATUS.INCOMPLETE) {
        const reason = data.response?.incomplete_details?.reason;
        finishReason = RESPONSES_INCOMPLETE_FINISH[reason] ?? OPENAI_FINISH.LENGTH;
      } else {
        finishReason = computeFinishReason(state);
      }

      state.finishReasonSent = true;
      state.finishReason = finishReason; // Mark for usage injection in stream.js
      
      const finalChunk = buildChunk(
        { id: state.chatId, created: state.created, model: state.model || MODEL_FALLBACK },
        {},
        finishReason
      );

      // Include usage in final chunk if available
      if (state.usage && typeof state.usage === "object") {
        finalChunk.usage = state.usage;
      }
      
      return recovered.length > 0 ? [...recovered, finalChunk] : finalChunk;
    }
    return recovered.length > 0 ? recovered : null;
  }

  // Error events from Responses API (e.g. model_not_found)
  if (eventType === "error" || eventType === "response.failed") {
    state.respTerminalSeen = true;
    // Avoid emitting duplicate errors (error + response.failed arrive back-to-back)
    if (state.finishReasonSent || state.streamError) return null;

    const error = data.error || data.response?.error;
    const message = error?.message || (typeof error === "string" ? error : null) || "Upstream response failed";
    state.streamError = { status: HTTP_STATUS.BAD_GATEWAY, message };
    state.error = error;
    state.finishReasonSent = true;
    return null;
  }

  // Reasoning summary delta or reasoning text delta → emit as reasoning_content for client thinking display
  if (eventType === "response.reasoning_summary_text.delta" || eventType === "response.reasoning_text.delta") {
    const delta = data.delta || "";
    if (!delta) return null;
    const blockKey = eventType === "response.reasoning_summary_text.delta"
      ? `reasoning_summary:${data.item_id ?? data.output_index ?? ""}:${data.summary_index ?? 0}`
      : `reasoning_text:${data.item_id ?? data.output_index ?? ""}:${data.content_index ?? 0}`;
    return emitReasoningChunk(state, delta, blockKey);
  }

  // Ignore other events
  return null;
}

// Register both directions
register(FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, null, openaiToOpenAIResponsesResponse);
register(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, null, openaiResponsesToOpenAIResponse);
