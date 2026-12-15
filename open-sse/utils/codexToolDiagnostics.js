import { RESPONSES_EVENT, RESPONSES_ITEM } from "../translator/schema/index.js";

// Limit diagnostics only. Never change, buffer, or reject a tool call.
const MAX_TRACKED_CALLS = 128;
const MAX_ID_LENGTH = 256;

function scanJson(call, text, stats) {
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (call.quoted) {
      if (call.escaped) call.escaped = false;
      else if (c === "\\") call.escaped = true;
      else if (c === '"') call.quoted = false;
    } else if (c === " " || c === "\t" || c === "\r" || c === "\n") {
      stats.structuralWhitespace++;
      stats.maxWhitespaceRun = Math.max(stats.maxWhitespaceRun, ++call.run);
    } else {
      call.run = 0;
      if (c === '"') call.quoted = true;
    }
  }
}

export function createCodexToolDiagnostics() {
  const calls = new Map();
  const stats = {
    deltas: 0, upstreamChars: 0, translatedChars: 0, snapshotChars: 0,
    structuralWhitespace: 0, maxWhitespaceRun: 0, partial: false, terminal: "missing",
  };

  function lookup(id) {
    if (typeof id !== "string" || !id || id.length > MAX_ID_LENGTH) {
      stats.partial = true;
      return;
    }
    if (!calls.has(id)) {
      if (calls.size >= MAX_TRACKED_CALLS) {
        stats.partial = true;
        return;
      }
      calls.set(id, { run: 0, quoted: false, escaped: false, emitted: false, snapshot: false });
    }
    return calls.get(id);
  }

  function observeItem(item, final) {
    const custom = item?.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL;
    if (!custom && item?.type !== RESPONSES_ITEM.FUNCTION_CALL) return;
    const call = lookup(item.id);
    if (!call || !final || call.snapshot) return;
    const text = custom ? item.input : item.arguments;
    if (typeof text !== "string") return;
    call.snapshot = true;
    stats.snapshotChars += text.length;
    // A done-only call is recovered from its snapshot. Never add a snapshot to deltas.
    if (!call.emitted) {
      stats.upstreamChars += text.length;
      if (!custom) scanJson(call, text, stats);
    }
  }

  function upstream(event) {
    const type = event.type;
    if (type === RESPONSES_EVENT.FUNCTION_CALL_ARGUMENTS_DELTA ||
        type === RESPONSES_EVENT.CUSTOM_TOOL_CALL_INPUT_DELTA) {
      const call = lookup(event.item_id);
      if (!call || typeof event.delta !== "string" || !event.delta) return;
      if (call.snapshot) {
        stats.partial = true;
        return;
      }
      call.emitted = true;
      stats.deltas++;
      stats.upstreamChars += event.delta.length;
      if (type === RESPONSES_EVENT.FUNCTION_CALL_ARGUMENTS_DELTA) scanJson(call, event.delta, stats);
    } else if (type === RESPONSES_EVENT.OUTPUT_ITEM_ADDED || type === RESPONSES_EVENT.OUTPUT_ITEM_DONE) {
      observeItem(event.item, type === RESPONSES_EVENT.OUTPUT_ITEM_DONE);
    } else if (type === RESPONSES_EVENT.COMPLETED || type === "response.done" ||
               type === RESPONSES_EVENT.INCOMPLETE || type === RESPONSES_EVENT.FAILED) {
      const status = event.response?.status;
      if (type === RESPONSES_EVENT.FAILED || status === "failed") stats.terminal = "failed";
      else if (type === RESPONSES_EVENT.INCOMPLETE || status === "incomplete") stats.terminal = "incomplete";
      else stats.terminal = "completed";
      if (Array.isArray(event.response?.output)) {
        for (const item of event.response.output) observeItem(item, true);
      }
    }
  }

  function translated(chunk) {
    const tools = chunk.choices?.[0]?.delta?.tool_calls;
    if (!Array.isArray(tools)) return;
    for (const tool of tools) {
      const text = tool?.function?.arguments;
      if (typeof text === "string") stats.translatedChars += text.length;
    }
  }

  function summary(usage) {
    if (!calls.size && !stats.partial) return;
    const usageSource = usage?.estimated ? "estimated" : usage ? "upstream" : "missing";
    return { ...stats, calls: calls.size, usageSource };
  }
  return { upstream, translated, summary };
}
