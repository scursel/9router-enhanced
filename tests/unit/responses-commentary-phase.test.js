import { afterEach, describe, expect, it, vi } from "vitest";
import "../translator/registerAll.js";

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { openaiResponsesToOpenAIResponse } = await import("../../open-sse/translator/response/openai-responses.js");
const { initState, translateResponse } = await import("../../open-sse/translator/index.js");
const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { createSSETransformStreamWithLogger } = await import("../../open-sse/utils/stream.js");
const { scanSSEBuffer, shouldCountReasoningAsContent } = await import("../../open-sse/services/emptyFailover.js");
const { handleForcedSSEToJson } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");
const { handleStreamingResponse, buildOnStreamComplete } = await import("../../open-sse/handlers/chatCore/streamingHandler.js");
const { createStreamController } = await import("../../open-sse/utils/streamHandler.js");
const { handleComboChat } = await import("../../open-sse/services/combo.js");
const { detectClientTool } = await import("../../open-sse/utils/clientDetector.js");
const { shouldRouteResponsesCommentaryToReasoning } = await import("../../open-sse/translator/concerns/reasoning.js");
const {
  RESPONSES_COMMENTARY_HEADER,
  TOKEN_SAVER_HEADER,
  hasInternalClientHeader,
  stripInternalClientHeaders,
} = await import("../../open-sse/config/runtimeConfig.js");
const { BaseExecutor } = await import("../../open-sse/executors/base.js");
const { getExecutor } = await import("../../open-sse/executors/index.js");
const { mockRootUndiciFetch, unmockRootUndiciFetch } = await import("../helpers/undiciFetchMock.js");

const ORIGINAL_COMMENTARY_ENV = process.env.RESPONSES_COMMENTARY_TO_REASONING;

afterEach(() => {
  if (ORIGINAL_COMMENTARY_ENV === undefined) {
    delete process.env.RESPONSES_COMMENTARY_TO_REASONING;
  } else {
    process.env.RESPONSES_COMMENTARY_TO_REASONING = ORIGINAL_COMMENTARY_ENV;
  }
});

function runChunks(events, { routeResponsesCommentaryToReasoning = true } = {}) {
  const state = { routeResponsesCommentaryToReasoning };
  const chunks = [];
  for (const ev of events) {
    const res = openaiResponsesToOpenAIResponse(ev, state);
    if (Array.isArray(res)) chunks.push(...res);
    else if (res) chunks.push(res);
  }
  const flushed = openaiResponsesToOpenAIResponse(null, state);
  if (Array.isArray(flushed)) chunks.push(...flushed);
  else if (flushed) chunks.push(flushed);
  return { state, chunks };
}

function collectChatDeltas(chunks) {
  let content = "";
  let reasoning = "";
  const toolCalls = new Map();
  let finishReason = null;

  for (const c of chunks) {
    const choice = c?.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta || {};
    if (typeof delta.content === "string") content += delta.content;
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
    for (const tc of delta.tool_calls || []) {
      const idx = tc.index ?? 0;
      const entry = toolCalls.get(idx) || { index: idx, id: "", name: "", arguments: "" };
      if (tc.id) entry.id = tc.id;
      if (tc.function?.name) entry.name += tc.function.name;
      if (tc.function?.arguments) entry.arguments += tc.function.arguments;
      toolCalls.set(idx, entry);
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  }

  return {
    content,
    reasoning,
    toolCalls: [...toolCalls.values()].sort((a, b) => a.index - b.index),
    finishReason,
  };
}

async function runSSETransform(events, sourceFormat = FORMATS.OPENAI, { routeResponsesCommentaryToReasoning = true } = {}) {
  const raw = events
    .map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
    .join("");
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(raw));
      controller.close();
    },
  });

  const output = stream.pipeThrough(
    createSSETransformStreamWithLogger(
      FORMATS.OPENAI_RESPONSES,
      sourceFormat,
      "codex",
      null,
      null,
      "gpt-6.1-sol",
      null,
      null,
      null,
      null,
      null,
      null,
      { routeResponsesCommentaryToReasoning }
    )
  );

  const reader = output.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function responsesSSE(events) {
  return events
    .map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
    .join("");
}

function sseStreamFromEvents(events, delays = []) {
  const encoder = new TextEncoder();
  let idx = 0;
  return new ReadableStream({
    async pull(controller) {
      if (idx >= events.length) {
        controller.close();
        return;
      }
      const delayMs = delays[idx] || 0;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      const ev = events[idx];
      controller.enqueue(encoder.encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`));
      idx++;
    },
  });
}

function forcedJsonCtx(raw, sourceFormat = FORMATS.OPENAI, extra = {}) {
  return {
    providerResponse: new Response(raw, {
      headers: { "content-type": "text/event-stream" },
    }),
    provider: "codex",
    model: "gpt-6.1-sol",
    sourceFormat,
    targetFormat: FORMATS.OPENAI_RESPONSES,
    body: { model: "gpt-6.1-sol", stream: false, messages: [] },
    stream: false,
    requestStartTime: Date.now(),
    connectionId: "test-conn",
    clientRawRequest: {
      endpoint: sourceFormat === FORMATS.OPENAI_RESPONSES ? "/v1/responses" : "/v1/chat/completions",
      headers: extra.headers || {},
    },
    trackDone: vi.fn(),
    appendLog: vi.fn(),
    ...extra,
  };
}

const msgItem = (id, text, phase) => ({
  id,
  type: "message",
  role: "assistant",
  ...(phase !== undefined ? { phase } : {}),
  content: [{ type: "output_text", text }],
});

describe("Responses commentary->reasoning opt-in gate & client detection", () => {
  it("defaults to false for generic OpenAI Chat clients and always stays false for Claude / non-OpenAI formats", () => {
    delete process.env.RESPONSES_COMMENTARY_TO_REASONING;
    expect(shouldRouteResponsesCommentaryToReasoning({ sourceFormat: FORMATS.OPENAI })).toBe(false);
    expect(shouldRouteResponsesCommentaryToReasoning({
      sourceFormat: FORMATS.OPENAI,
      headers: { "user-agent": "OpenAI/Python 1.50.0" },
    })).toBe(false);

    // Claude /v1/messages stays false even when env + opt-in header + Hermes UA are set
    process.env.RESPONSES_COMMENTARY_TO_REASONING = "1";
    expect(shouldRouteResponsesCommentaryToReasoning({
      sourceFormat: FORMATS.CLAUDE,
      clientTool: "hermes",
      headers: {
        "user-agent": "HermesAgent/1.0",
        [RESPONSES_COMMENTARY_HEADER]: "reasoning",
      },
    })).toBe(false);

    // Claude CLI on OpenAI endpoint is also blocked
    expect(shouldRouteResponsesCommentaryToReasoning({
      sourceFormat: FORMATS.OPENAI,
      clientTool: "claude",
      headers: {
        "user-agent": "claude-cli/2.1.0",
        [RESPONSES_COMMENTARY_HEADER]: "reasoning",
      },
    })).toBe(false);
  });

  it("detects Hermes Agent from headers without misclassifying Codex or Claude UAs", () => {
    expect(detectClientTool({ "user-agent": "HermesAgent/1.0" })).toBe("hermes");
    expect(detectClientTool({ "user-agent": "Hermes-Agent/0.9" })).toBe("hermes");
    expect(detectClientTool({ "x-title": "Hermes Agent" })).toBe("hermes");
    expect(detectClientTool({ "http-referer": "https://hermes-agent.nousresearch.com" })).toBe("hermes");
    // Codex Desktop/CLI keeps precedence even if string contains Hermes Agent
    expect(detectClientTool({ "user-agent": "codex_cli_rs/0.0.0 (Hermes Agent)" })).toBe("codex");
  });

  it("activates via Hermes detection, explicit header, or RESPONSES_COMMENTARY_TO_REASONING env and honors explicit opt-out", () => {
    delete process.env.RESPONSES_COMMENTARY_TO_REASONING;

    expect(shouldRouteResponsesCommentaryToReasoning({
      sourceFormat: FORMATS.OPENAI,
      clientTool: "hermes",
    })).toBe(true);

    expect(shouldRouteResponsesCommentaryToReasoning({
      sourceFormat: FORMATS.OPENAI,
      headers: { "X-Title": "Hermes Agent" },
    })).toBe(true);

    expect(shouldRouteResponsesCommentaryToReasoning({
      sourceFormat: FORMATS.OPENAI,
      headers: { [RESPONSES_COMMENTARY_HEADER]: "reasoning" },
    })).toBe(true);

    process.env.RESPONSES_COMMENTARY_TO_REASONING = "1";
    expect(shouldRouteResponsesCommentaryToReasoning({
      sourceFormat: FORMATS.OPENAI,
      headers: { "user-agent": "OpenAI/Python 1.50.0" },
    })).toBe(true);

    // Explicit header opt-out wins over both env and Hermes detection
    expect(shouldRouteResponsesCommentaryToReasoning({
      sourceFormat: FORMATS.OPENAI,
      clientTool: "hermes",
      headers: { [RESPONSES_COMMENTARY_HEADER]: "content" },
    })).toBe(false);
  });
});

describe("Generic Chat & Claude /v1/messages preservation (non-opted-in / never-Claude)", () => {
  it("keeps phase:commentary in visible content for generic Chat clients in streaming and forced SSE->JSON", async () => {
    delete process.env.RESPONSES_COMMENTARY_TO_REASONING;
    const events = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_c1", output_index: 0, delta: "Vou verificar agora..." },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: msgItem("msg_c1", "Vou verificar agora...", "commentary"),
      },
      {
        type: "response.completed",
        response: {
          id: "resp_generic",
          status: "completed",
          output: [msgItem("msg_c1", "Vou verificar agora...", "commentary")],
          usage: { input_tokens: 10, output_tokens: 4 },
        },
      },
    ];

    const summary = collectChatDeltas(runChunks(events, { routeResponsesCommentaryToReasoning: false }).chunks);
    expect(summary.content).toBe("Vou verificar agora...");
    expect(summary.reasoning).toBe("");
    expect(summary.finishReason).toBe("stop");

    const sseOut = await runSSETransform(events, FORMATS.OPENAI, { routeResponsesCommentaryToReasoning: false });
    const scan = scanSSEBuffer(sseOut);
    expect(scan.sawContent).toBe(true);
    expect(sseOut).not.toContain("reasoning_content");

    const forced = await handleForcedSSEToJson(forcedJsonCtx(responsesSSE(events), FORMATS.OPENAI));
    const json = await forced.response.json();
    expect(json.choices[0].message.content).toBe("Vou verificar agora...");
    expect(json.choices[0].message.reasoning_content).toBeUndefined();
    expect(json.choices[0].finish_reason).toBe("stop");
  });

  it("keeps commentary in visible text (never unsigned thinking block) for Claude /v1/messages even when opt-in env is on", async () => {
    process.env.RESPONSES_COMMENTARY_TO_REASONING = "1";
    const events = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_c1", output_index: 0, delta: "Checking files..." },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: msgItem("msg_c1", "Checking files...", "commentary"),
      },
      {
        type: "response.completed",
        response: { status: "completed", usage: { input_tokens: 10, output_tokens: 5 } },
      },
    ];

    // Even if a caller passes routeResponsesCommentaryToReasoning: true, stream.js + initState
    // keep it disabled whenever sourceFormat !== FORMATS.OPENAI.
    const sseText = await runSSETransform(events, FORMATS.CLAUDE, { routeResponsesCommentaryToReasoning: true });
    expect(sseText).toContain('"type":"text_delta"');
    expect(sseText).toContain('"text":"Checking files..."');
    expect(sseText).not.toContain('"type":"thinking_delta"');

    // Direct translateResponse path (initState(FORMATS.CLAUDE) has no opt-in flag)
    const state = initState(FORMATS.CLAUDE);
    const out = [];
    for (const ev of events) {
      out.push(...translateResponse(FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE, ev, state));
    }
    const flushed = translateResponse(FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE, null, state);
    if (flushed) out.push(...flushed);
    const thinking = out.filter((e) => e?.type === "content_block_delta" && e.delta?.type === "thinking_delta");
    const text = out
      .filter((e) => e?.type === "content_block_delta" && e.delta?.type === "text_delta")
      .map((e) => e.delta.text)
      .join("");
    expect(thinking).toHaveLength(0);
    expect(text).toBe("Checking files...");

    // Forced SSE->JSON for Claude /v1/messages even with opt-in header
    const forced = await handleForcedSSEToJson(forcedJsonCtx(responsesSSE(events), FORMATS.CLAUDE, {
      headers: { [RESPONSES_COMMENTARY_HEADER]: "reasoning", "user-agent": "HermesAgent/1.0" },
    }));
    const json = await forced.response.json();
    expect(json.content).toEqual([{ type: "text", text: "Checking files..." }]);
    expect(json.stop_reason).toBe("end_turn");
  });
});

describe("Responses API phase:commentary/analysis streaming translation (opt-in / Hermes)", () => {
  it("routes phase:commentary-only stream to reasoning_content with empty content and finish_reason:stop", async () => {
    const events = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      {
        type: "response.output_text.delta",
        item_id: "msg_c1",
        output_index: 0,
        delta: "Vou verificar ",
      },
      {
        type: "response.output_text.delta",
        item_id: "msg_c1",
        output_index: 0,
        delta: "agora...",
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: msgItem("msg_c1", "Vou verificar agora...", "commentary"),
      },
      {
        type: "response.completed",
        response: {
          id: "resp_c1",
          status: "completed",
          output: [msgItem("msg_c1", "Vou verificar agora...", "commentary")],
        },
      },
    ];

    const { chunks } = runChunks(events);
    const summary = collectChatDeltas(chunks);
    expect(summary.content).toBe("");
    expect(summary.reasoning).toBe("Vou verificar agora...");
    expect(summary.toolCalls).toEqual([]);
    expect(summary.finishReason).toBe("stop");
    expect(chunks.some((c) => c.choices?.[0]?.delta?.content)).toBe(false);

    const sseOut = await runSSETransform(events, FORMATS.OPENAI, { routeResponsesCommentaryToReasoning: true });
    const scanWithReasoning = scanSSEBuffer(sseOut, { sawContent: false, finishReason: null }, { countReasoningAsContent: true });
    expect(scanWithReasoning.sawContent).toBe(true);
    expect(scanWithReasoning.finishReason).toBe("stop");
  });

  it("routes phase:analysis and case/whitespace-padded phase:Commentary to reasoning_content", () => {
    for (const rawPhase of ["analysis", " Commentary "]) {
      const events = [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { id: "msg_a1", type: "message", role: "assistant", phase: rawPhase, content: [] },
        },
        {
          type: "response.output_text.delta",
          item_id: "msg_a1",
          output_index: 0,
          delta: "internal plan",
        },
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [msgItem("msg_a1", "internal plan", rawPhase)],
          },
        },
      ];

      const summary = collectChatDeltas(runChunks(events).chunks);
      expect(summary.content).toBe("");
      expect(summary.reasoning).toBe("internal plan");
      expect(summary.finishReason).toBe("stop");
    }
  });

  it("routes commentary + tool_calls into reasoning_content and tool_calls in streaming", () => {
    const events = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      {
        type: "response.output_text.delta",
        item_id: "msg_c1",
        output_index: 0,
        delta: "Checking disk...",
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: msgItem("msg_c1", "Checking disk...", "commentary"),
      },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "terminal" },
      },
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_1",
        output_index: 1,
        delta: '{"cmd":"df -h"}',
      },
      {
        type: "response.output_item.done",
        output_index: 1,
        item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "terminal", arguments: '{"cmd":"df -h"}' },
      },
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            msgItem("msg_c1", "Checking disk...", "commentary"),
            { id: "fc_1", type: "function_call", call_id: "call_1", name: "terminal", arguments: '{"cmd":"df -h"}' },
          ],
        },
      },
    ];

    const summary = collectChatDeltas(runChunks(events).chunks);
    expect(summary.content).toBe("");
    expect(summary.reasoning).toBe("Checking disk...");
    expect(summary.toolCalls).toEqual([
      { index: 0, id: "call_1", name: "terminal", arguments: '{"cmd":"df -h"}' },
    ]);
    expect(summary.finishReason).toBe("tool_calls");
  });

  it("routes commentary to reasoning_content and final_answer to content without duplication", () => {
    const events = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_c1", output_index: 0, delta: "Let me check. " },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: msgItem("msg_c1", "Let me check. ", "commentary"),
      },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { id: "msg_f1", type: "message", role: "assistant", phase: "final_answer", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_f1", output_index: 1, delta: "Done!" },
      {
        type: "response.output_item.done",
        output_index: 1,
        item: msgItem("msg_f1", "Done!", "final_answer"),
      },
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            msgItem("msg_c1", "Let me check. ", "commentary"),
            msgItem("msg_f1", "Done!", "final_answer"),
          ],
        },
      },
    ];

    const summary = collectChatDeltas(runChunks(events).chunks);
    expect(summary.reasoning).toBe("Let me check. ");
    expect(summary.content).toBe("Done!");
    expect(summary.finishReason).toBe("stop");
  });

  it("preserves normal content for phaseless messages", () => {
    const events = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_plain", type: "message", role: "assistant", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_plain", output_index: 0, delta: "Plain reply" },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: msgItem("msg_plain", "Plain reply"),
      },
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [msgItem("msg_plain", "Plain reply")],
        },
      },
    ];

    const summary = collectChatDeltas(runChunks(events).chunks);
    expect(summary.content).toBe("Plain reply");
    expect(summary.reasoning).toBe("");
    expect(summary.finishReason).toBe("stop");
  });

  it("retains commentary phase when output_item.done omits phase (no deltas)", () => {
    const events = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: msgItem("msg_c1", "Recovered narration"), // omits phase
      },
      {
        type: "response.completed",
        response: { status: "completed", output: [msgItem("msg_c1", "Recovered narration")] },
      },
    ];

    const summary = collectChatDeltas(runChunks(events).chunks);
    expect(summary.reasoning).toBe("Recovered narration");
    expect(summary.content).toBe("");
  });

  it("clears active commentary phase when a non-message item starts so later phaseless items do not inherit it", () => {
    const events = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_c1", output_index: 0, delta: "Narration" },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "ping" },
      },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 1, delta: "{}" },
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            msgItem("msg_c1", "Narration", "commentary"),
            { id: "fc_1", type: "function_call", call_id: "call_1", name: "ping", arguments: "{}" },
            msgItem("msg_unannounced", "Actual answer"),
          ],
        },
      },
    ];

    const summary = collectChatDeltas(runChunks(events).chunks);
    expect(summary.reasoning).toBe("Narration");
    expect(summary.content).toBe("Actual answer");
    expect(summary.finishReason).toBe("tool_calls");
  });

  it("maps response.incomplete with commentary to finish_reason:length", () => {
    const events = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_c1", output_index: 0, delta: "Half narration" },
      {
        type: "response.incomplete",
        response: {
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
        },
      },
    ];

    const summary = collectChatDeltas(runChunks(events).chunks);
    expect(summary.reasoning).toBe("Half narration");
    expect(summary.content).toBe("");
    expect(summary.finishReason).toBe("length");
  });

  it("inserts \\n\\n separator between distinct reasoning summary + commentary blocks + final_answer without breaking intra-block deltas", () => {
    const events = [
      {
        type: "response.reasoning_summary_text.delta",
        item_id: "rs_1",
        output_index: 0,
        summary_index: 0,
        delta: "Checking ",
      },
      {
        type: "response.reasoning_summary_text.delta",
        item_id: "rs_1",
        output_index: 0,
        summary_index: 0,
        delta: "files.",
      },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_c1", output_index: 1, delta: "First " },
      { type: "response.output_text.delta", item_id: "msg_c1", output_index: 1, delta: "commentary." },
      {
        type: "response.output_item.done",
        output_index: 1,
        item: msgItem("msg_c1", "First commentary.", "commentary"),
      },
      {
        type: "response.output_item.added",
        output_index: 2,
        item: { id: "msg_c2", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_c2", output_index: 2, delta: "Second commentary." },
      {
        type: "response.output_item.done",
        output_index: 2,
        item: msgItem("msg_c2", "Second commentary.", "commentary"),
      },
      {
        type: "response.output_item.added",
        output_index: 3,
        item: { id: "msg_f1", type: "message", role: "assistant", phase: "final_answer", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_f1", output_index: 3, delta: "Final answer." },
      {
        type: "response.completed",
        response: { status: "completed" },
      },
    ];

    const summary = collectChatDeltas(runChunks(events).chunks);
    expect(summary.reasoning).toBe("Checking files.\n\nFirst commentary.\n\nSecond commentary.");
    expect(summary.content).toBe("Final answer.");
    expect(summary.finishReason).toBe("stop");
  });

  it("does not duplicate \\n\\n when a block already ends with newline", () => {
    const events = [
      {
        type: "response.reasoning_summary_text.delta",
        item_id: "rs_1",
        summary_index: 0,
        delta: "Summary line.\n",
      },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_c1", output_index: 1, delta: "Next step." },
      { type: "response.completed", response: { status: "completed" } },
    ];

    const summary = collectChatDeltas(runChunks(events).chunks);
    expect(summary.reasoning).toBe("Summary line.\nNext step.");
  });

  it("documents A-6 edge case: when phase only arrives in output_item.done after phaseless deltas, deltas remain in content without duplication", () => {
    const events = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_late", type: "message", role: "assistant", content: [] }, // phase omitted here
      },
      { type: "response.output_text.delta", item_id: "msg_late", output_index: 0, delta: "Already streamed." },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: msgItem("msg_late", "Already streamed.", "commentary"), // phase only on done
      },
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [msgItem("msg_late", "Already streamed.", "commentary")],
        },
      },
    ];

    const summary = collectChatDeltas(runChunks(events).chunks);
    expect(summary.content).toBe("Already streamed.");
    expect(summary.reasoning).toBe("");
    expect(summary.finishReason).toBe("stop");
  });
});

describe("Responses API recoverOutputItem phase handling (no output_text.delta)", () => {
  it("recovers commentary-only completed.output into reasoning_content when opted in", () => {
    const { chunks } = runChunks([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [msgItem("m1", "Mid-turn thought", "commentary")],
        },
      },
    ]);
    const summary = collectChatDeltas(chunks);
    expect(summary.content).toBe("");
    expect(summary.reasoning).toBe("Mid-turn thought");
    expect(summary.finishReason).toBe("stop");
  });

  it("recovers analysis-only completed.output into reasoning_content when opted in", () => {
    const { chunks } = runChunks([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [msgItem("m1", "Scratchpad", "analysis")],
        },
      },
    ]);
    const summary = collectChatDeltas(chunks);
    expect(summary.content).toBe("");
    expect(summary.reasoning).toBe("Scratchpad");
    expect(summary.finishReason).toBe("stop");
  });

  it("recovers commentary + final_answer from completed.output into reasoning_content and content when opted in", () => {
    const { chunks } = runChunks([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            msgItem("m1", "Checking...", "commentary"),
            msgItem("m2", "All good.", "final_answer"),
          ],
        },
      },
    ]);
    const summary = collectChatDeltas(chunks);
    expect(summary.reasoning).toBe("Checking...");
    expect(summary.content).toBe("All good.");
    expect(summary.finishReason).toBe("stop");
  });

  it("keeps id-less commentary and id-less final_answer even when their text matches", () => {
    const { chunks } = runChunks([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            msgItem(undefined, "Same text", "commentary"),
            msgItem(undefined, "Same text", "final_answer"),
          ],
        },
      },
    ]);
    const summary = collectChatDeltas(chunks);
    expect(summary.reasoning).toBe("Same text");
    expect(summary.content).toBe("Same text");
    expect(summary.finishReason).toBe("stop");
  });
});

describe("Forced SSE->JSON (handleForcedSSEToJson) phase:commentary handling", () => {
  it("routes commentary-only output into reasoning_content with empty content for Hermes / opt-in Chat client", async () => {
    const raw = responsesSSE([
      { type: "response.created", response: { id: "resp_1", created_at: 1700000000 } },
      { type: "response.output_item.done", output_index: 0, item: msgItem("m1", "Vou verificar agora...", "commentary") },
      { type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 10, output_tokens: 4 } } },
    ]);

    for (const extra of [
      { headers: { "user-agent": "HermesAgent/1.0" } },
      { headers: { "x-title": "Hermes Agent" } },
      { headers: { [RESPONSES_COMMENTARY_HEADER]: "reasoning" } },
    ]) {
      const result = await handleForcedSSEToJson(forcedJsonCtx(raw, FORMATS.OPENAI, extra));
      expect(result.success).toBe(true);
      const json = await result.response.json();
      expect(json.choices[0].message.content).toBe("");
      expect(json.choices[0].message.reasoning_content).toBe("Vou verificar agora...");
      expect(json.choices[0].finish_reason).toBe("stop");
    }
  });

  it("preserves commentary as visible preamble on healthy commentary + function_call turns (even when opted in)", async () => {
    const raw = responsesSSE([
      { type: "response.created", response: { id: "resp_2", created_at: 1700000000 } },
      { type: "response.output_item.done", output_index: 0, item: msgItem("m1", "Running tool", "commentary") },
      { type: "response.output_item.done", output_index: 1, item: { id: "fc_1", type: "function_call", call_id: "c1", name: "read", arguments: '{"p":"a"}' } },
      { type: "response.completed", response: { id: "resp_2", status: "completed", usage: { input_tokens: 10, output_tokens: 8 } } },
    ]);
    const result = await handleForcedSSEToJson(forcedJsonCtx(raw, FORMATS.OPENAI, {
      headers: { "user-agent": "HermesAgent/1.0" },
    }));
    const json = await result.response.json();
    expect(json.choices[0].message.content).toBe("Running tool");
    expect(json.choices[0].message.reasoning_content).toBeUndefined();
    expect(json.choices[0].message.tool_calls).toHaveLength(1);
    expect(json.choices[0].finish_reason).toBe("tool_calls");
  });

  it("returns final_answer cleanly without hiding commentary when both final_answer and commentary are present", async () => {
    const raw = responsesSSE([
      { type: "response.created", response: { id: "resp_3", created_at: 1700000000 } },
      { type: "response.output_item.done", output_index: 0, item: msgItem("m1", "Step 1 narration", "commentary") },
      { type: "response.output_item.done", output_index: 1, item: msgItem("m2", "Final result", "final_answer") },
      { type: "response.completed", response: { id: "resp_3", status: "completed", usage: { input_tokens: 10, output_tokens: 10 } } },
    ]);
    const result = await handleForcedSSEToJson(forcedJsonCtx(raw, FORMATS.OPENAI, {
      headers: { "user-agent": "HermesAgent/1.0" },
    }));
    const json = await result.response.json();
    expect(json.choices[0].message.content).toBe("Final result");
    expect(json.choices[0].message.reasoning_content).toBeUndefined();
    expect(json.choices[0].finish_reason).toBe("stop");
  });

  it("keeps phaseless message in content with no reasoning_content", async () => {
    const raw = responsesSSE([
      { type: "response.created", response: { id: "resp_4", created_at: 1700000000 } },
      { type: "response.output_item.done", output_index: 0, item: msgItem("m1", "Normal text") },
      { type: "response.completed", response: { id: "resp_4", status: "completed", usage: { input_tokens: 5, output_tokens: 3 } } },
    ]);
    const result = await handleForcedSSEToJson(forcedJsonCtx(raw, FORMATS.OPENAI));
    const json = await result.response.json();
    expect(json.choices[0].message.content).toBe("Normal text");
    expect(json.choices[0].message.reasoning_content).toBeUndefined();
    expect(json.choices[0].finish_reason).toBe("stop");
  });

  it("preserves phase untouched for native OPENAI_RESPONSES clients", async () => {
    const raw = responsesSSE([
      { type: "response.created", response: { id: "resp_5", created_at: 1700000000 } },
      { type: "response.output_item.done", output_index: 0, item: msgItem("m1", "Narration", "commentary") },
      { type: "response.output_item.done", output_index: 1, item: msgItem("m2", "Answer", "final_answer") },
      { type: "response.completed", response: { id: "resp_5", status: "completed", usage: { input_tokens: 5, output_tokens: 5 } } },
    ]);
    const result = await handleForcedSSEToJson(forcedJsonCtx(raw, FORMATS.OPENAI_RESPONSES));
    const json = await result.response.json();
    expect(json.output[0].phase).toBe("commentary");
    expect(json.output[1].phase).toBe("final_answer");
  });
});

describe("Combo + emptyFailover integration with commentary->reasoning mode", () => {
  const LOG = { line: vi.fn(), errorLine: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

  async function buildMemberStream({
    provider = "codex",
    targetFormat = FORMATS.OPENAI_RESPONSES,
    model = "gpt-6.1-sol",
    events = [],
    delays = [],
    rawSSELines = null,
    headers = {},
  }) {
    const body = { model, stream: true, messages: [{ role: "user", content: "hi" }] };
    const streamBody = rawSSELines
      ? new ReadableStream({
          start(controller) {
            const enc = new TextEncoder();
            for (const line of rawSSELines) controller.enqueue(enc.encode(line));
            controller.close();
          },
        })
      : sseStreamFromEvents(events, delays);

    const { onStreamComplete, streamDetailId } = buildOnStreamComplete({
      provider,
      model,
      connectionId: "conn",
      apiKey: "sk-x",
      requestStartTime: Date.now(),
      body,
      stream: true,
      clientRawRequest: { endpoint: "/v1/chat/completions", headers },
      reqTag: "t",
      log: LOG,
    });

    const res = await handleStreamingResponse({
      providerResponse: new Response(streamBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
      provider,
      model,
      sourceFormat: FORMATS.OPENAI,
      targetFormat,
      body,
      stream: true,
      requestStartTime: Date.now(),
      connectionId: "conn",
      apiKey: "sk-x",
      clientRawRequest: { endpoint: "/v1/chat/completions", headers },
      streamController: createStreamController({ log: LOG, provider, model }),
      onStreamComplete,
      streamDetailId,
      reqTag: "t",
      log: LOG,
    });
    return res.response;
  }

  it("commits commentary-only Codex stream immediately for Hermes without failing over to the next combo model", async () => {
    const commentaryOnlyEvents = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_c1", output_index: 0, delta: "Checking files..." },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: msgItem("msg_c1", "Checking files...", "commentary"),
      },
      { type: "response.completed", response: { status: "completed" } },
    ];
    const fallbackEvents = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_f2", type: "message", role: "assistant", phase: "final_answer", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_f2", output_index: 0, delta: "from-m1" },
      { type: "response.completed", response: { status: "completed" } },
    ];

    const tried = [];
    const res = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["codex/m0", "codex/m1"],
      handleSingleModel: async (_b, m) => {
        tried.push(m);
        return buildMemberStream({
          model: m,
          events: m === "codex/m0" ? commentaryOnlyEvents : fallbackEvents,
          headers: { "user-agent": "HermesAgent/1.0" },
        });
      },
      log: LOG,
      comboName: "hermes-commentary-no-failover",
      comboStrategy: "fallback",
    });

    const out = await res.text();
    expect(tried).toEqual(["codex/m0"]);
    expect(out).toContain('"reasoning_content":"Checking files..."');
    expect(out).toContain('"finish_reason":"stop"');
    expect(out).not.toContain("from-m1");
  });

  it("releases combo peek immediately on first commentary delta even when later completion is delayed (no 45s hold)", async () => {
    const delayedEvents = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_c1", output_index: 0, delta: "Early narration" },
      { type: "response.completed", response: { status: "completed" } },
    ];

    const startedAt = Date.now();
    const tried = [];
    const res = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["codex/m0", "codex/m1"],
      handleSingleModel: async (_b, m) => {
        tried.push(m);
        return buildMemberStream({
          model: m,
          events: delayedEvents,
          delays: [0, 0, 250],
          headers: { [RESPONSES_COMMENTARY_HEADER]: "reasoning" },
        });
      },
      log: LOG,
      comboName: "hermes-no-peek-hold",
      comboStrategy: "fallback",
    });
    const peekDurationMs = Date.now() - startedAt;

    expect(tried).toEqual(["codex/m0"]);
    // handleComboChat returned before the 250ms delayed response.completed arrived
    expect(peekDurationMs).toBeLessThan(200);
    const out = await res.text();
    expect(out).toContain('"reasoning_content":"Early narration"');
    expect(out).toContain('"finish_reason":"stop"');
  });

  it("still fails over when a Codex combo member produces genuinely empty output (no commentary, no content)", async () => {
    const emptyEvents = [
      { type: "response.created", response: { id: "resp_empty", status: "in_progress" } },
      { type: "response.completed", response: { id: "resp_empty", status: "completed", output: [] } },
    ];
    const goodEvents = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_ok", type: "message", role: "assistant", phase: "final_answer", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_ok", output_index: 0, delta: "Recovered from m1" },
      { type: "response.completed", response: { status: "completed" } },
    ];

    const tried = [];
    const res = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["codex/m0", "codex/m1"],
      handleSingleModel: async (_b, m) => {
        tried.push(m);
        return buildMemberStream({
          model: m,
          events: m === "codex/m0" ? emptyEvents : goodEvents,
          headers: { "user-agent": "HermesAgent/1.0" },
        });
      },
      log: LOG,
      comboName: "hermes-empty-still-failover",
      comboStrategy: "fallback",
    });

    const out = await res.text();
    expect(tried).toEqual(["codex/m0", "codex/m1"]);
    expect(out).toContain("Recovered from m1");
  });

  it("still fails over non-Responses Chat members that emit only reasoning_content for Hermes", async () => {
    const tried = [];
    const chatReasoningOnly = [
      'data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n',
      'data: {"id":"x","choices":[{"index":0,"delta":{"reasoning_content":"aborting thought"},"finish_reason":null}]}\n\n',
      'data: {"id":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ];
    const codexOk = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_ok", type: "message", role: "assistant", phase: "final_answer", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_ok", output_index: 0, delta: "from-codex" },
      { type: "response.completed", response: { status: "completed" } },
    ];

    const res = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["openai/chat-m0", "codex/m1"],
      handleSingleModel: async (_b, m) => {
        tried.push(m);
        if (m === "openai/chat-m0") {
          return buildMemberStream({
            provider: "openai",
            targetFormat: FORMATS.OPENAI,
            model: "chat-m0",
            rawSSELines: chatReasoningOnly,
            headers: { "user-agent": "HermesAgent/1.0" },
          });
        }
        return buildMemberStream({
          provider: "codex",
          targetFormat: FORMATS.OPENAI_RESPONSES,
          model: "m1",
          events: codexOk,
          headers: { "user-agent": "HermesAgent/1.0" },
        });
      },
      log: LOG,
      comboName: "hermes-mixed-combo",
      comboStrategy: "fallback",
    });

    const out = await res.text();
    expect(tried).toEqual(["openai/chat-m0", "codex/m1"]);
    expect(out).toContain("from-codex");
  });

  it("generic Chat client (no opt-in) commits Codex commentary in visible content without failover", async () => {
    delete process.env.RESPONSES_COMMENTARY_TO_REASONING;
    const commentaryEvents = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_c1", output_index: 0, delta: "Visible narration" },
      { type: "response.completed", response: { status: "completed" } },
    ];
    const tried = [];
    const res = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["codex/m0", "codex/m1"],
      handleSingleModel: async (_b, m) => {
        tried.push(m);
        return buildMemberStream({
          model: m,
          events: commentaryEvents,
          headers: { "user-agent": "OpenAI/Python 1.50.0" },
        });
      },
      log: LOG,
      comboName: "generic-commentary-visible",
      comboStrategy: "fallback",
    });

    const out = await res.text();
    expect(tried).toEqual(["codex/m0"]);
    expect(out).toContain('"content":"Visible narration"');
    expect(out).not.toContain("reasoning_content");
  });
});

describe("x-9router-responses-commentary upstream isolation & cross-model no-op", () => {
  afterEach(() => {
    unmockRootUndiciFetch();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("stripInternalClientHeaders and hasInternalClientHeader strip internal headers case-insensitively across container types", () => {
    const plain = {
      "Content-Type": "application/json",
      [RESPONSES_COMMENTARY_HEADER]: "reasoning",
      "X-9Router-Responses-Commentary": "reasoning",
      "X-9Router-Token-Saver": "off",
      Authorization: "Bearer test-token",
    };
    expect(hasInternalClientHeader(plain)).toBe(true);
    const cleanPlain = stripInternalClientHeaders(plain);
    expect(cleanPlain).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer test-token",
    });
    expect(hasInternalClientHeader(cleanPlain)).toBe(false);

    const headersObj = new Headers([
      ["Authorization", "Bearer test-token"],
      ["X-9Router-Responses-Commentary", "reasoning"],
      ["x-9router-token-saver", "off"],
    ]);
    expect(hasInternalClientHeader(headersObj)).toBe(true);
    const cleanHeadersObj = stripInternalClientHeaders(headersObj);
    expect(cleanHeadersObj).toBeInstanceOf(Headers);
    expect(cleanHeadersObj.get("authorization")).toBe("Bearer test-token");
    expect(cleanHeadersObj.get(RESPONSES_COMMENTARY_HEADER)).toBeNull();
    expect(cleanHeadersObj.get(TOKEN_SAVER_HEADER)).toBeNull();

    const tuples = [
      ["Authorization", "Bearer test-token"],
      ["X-9Router-Responses-Commentary", "reasoning"],
      ["x-9router-token-saver", "off"],
    ];
    expect(hasInternalClientHeader(tuples)).toBe(true);
    expect(stripInternalClientHeaders(tuples)).toEqual([["Authorization", "Bearer test-token"]]);
  });

  it("executors never emit x-9router-responses-commentary in buildHeaders and BaseExecutor.execute strips overrides", async () => {
    const rawHeaders = {
      [RESPONSES_COMMENTARY_HEADER]: "reasoning",
      "X-9Router-Responses-Commentary": "reasoning",
      [TOKEN_SAVER_HEADER]: "off",
      "user-agent": "HermesAgent/1.0",
      "anthropic-beta": "context-1m-2025-08-07",
    };

    const executorCases = [
      ["openai", "gpt-4o"],
      ["openrouter", "openai/gpt-4o"],
      ["claude", "claude-sonnet-4-6"],
      ["anthropic", "claude-sonnet-4-6"],
      ["gemini", "gemini-2.5-flash"],
      ["openai-compatible-chat-subq", "subq-savant-1.4"],
      ["openai-compatible-responses-subq", "gpt-5"],
      ["codex", "gpt-5.3-codex"],
      ["opencode-zen", "muse-spark"],
      ["opencode-go", "deepseek-v4.1-flash"],
      ["opencode", "big-pickle"],
    ];

    for (const [provider, model] of executorCases) {
      const executor = getExecutor(provider);
      const credentials = {
        apiKey: "test-key",
        accessToken: "test-token",
        connectionId: "conn-1",
        rawHeaders: { ...rawHeaders },
        providerSpecificData: { baseUrl: "https://example.test/v1", apiType: provider.includes("responses") ? "responses" : "chat" },
      };
      const built = executor.buildHeaders(credentials, true, "https://example.test/v1/chat/completions", model, {});
      const lowerKeys = Object.keys(built).map((k) => k.toLowerCase());
      expect(lowerKeys).not.toContain(RESPONSES_COMMENTARY_HEADER);
      expect(lowerKeys).not.toContain(TOKEN_SAVER_HEADER);
    }

    const directFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const baseExec = new BaseExecutor("openai", { baseUrl: "https://api.example.test/v1/chat/completions", headers: {} });
    await baseExec.execute({
      model: "gpt-4o",
      body: { model: "gpt-4o", messages: [] },
      stream: false,
      credentials: { apiKey: "test-key", rawHeaders },
      providerOverrides: {
        headers: {
          "X-9Router-Responses-Commentary": "reasoning",
          "x-9router-token-saver": "off",
          "X-Custom-Provider": "keep-me",
        },
      },
      directFetch,
    });

    expect(directFetch).toHaveBeenCalledOnce();
    const [, sentOpts] = directFetch.mock.calls[0];
    const sentLowerKeys = Object.keys(sentOpts.headers).map((k) => k.toLowerCase());
    expect(sentLowerKeys).not.toContain(RESPONSES_COMMENTARY_HEADER);
    expect(sentLowerKeys).not.toContain(TOKEN_SAVER_HEADER);
    expect(sentOpts.headers["X-Custom-Provider"]).toBe("keep-me");
  });

  it("proxyAwareFetch strips x-9router-responses-commentary and x-9router-token-saver from outbound requests", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response("{}", { status: 200 }));
    mockRootUndiciFetch(fetchMock);
    vi.resetModules();
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");

    await proxyAwareFetch("https://api.example.test/v1/responses", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-key",
        "Content-Type": "application/json",
        [RESPONSES_COMMENTARY_HEADER]: "reasoning",
        "X-9Router-Token-Saver": "off",
      },
      body: "{}",
    });

    await proxyAwareFetch("https://api.example.test/v1/chat/completions", {
      method: "POST",
      headers: new Headers({
        Authorization: "Bearer test-key",
        "X-9Router-Responses-Commentary": "reasoning",
        "x-9router-token-saver": "off",
      }),
      body: "{}",
    });

    await proxyAwareFetch("https://api.example.test/v1/chat/completions", {
      method: "POST",
      headers: [
        ["Authorization", "Bearer test-key"],
        ["X-9Router-Responses-Commentary", "reasoning"],
        ["x-9router-token-saver", "off"],
      ],
      body: "{}",
    });

    await proxyAwareFetch(
      "https://api.example.test/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer test-key",
          "X-9Router-Responses-Commentary": "reasoning",
          "x-9router-token-saver": "off",
        },
        body: "{}",
      },
      { vercelRelayUrl: "https://relay.example/api/relay" }
    );

    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const [, opts] of fetchMock.mock.calls) {
      const lowerKeys = (opts.headers instanceof Headers
        ? [...opts.headers.keys()]
        : Array.isArray(opts.headers)
          ? opts.headers.map(([k]) => k)
          : Object.keys(opts.headers)
      ).map((k) => k.toLowerCase());
      expect(lowerKeys).not.toContain(RESPONSES_COMMENTARY_HEADER);
      expect(lowerKeys).not.toContain(TOKEN_SAVER_HEADER);
      expect(lowerKeys).toContain("authorization");
    }
  });

  it("is a strict no-op for non-Responses providers and non-commentary Responses turns even with header opt-in", async () => {
    const readStream = async (res) => {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      return text + decoder.decode();
    };

    for (const [provider, targetFormat, model, sseLines] of [
      [
        "openai",
        FORMATS.OPENAI,
        "gpt-4o",
        [
          'data: {"id":"chat-1","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello"},"finish_reason":null}]}\n\n',
          'data: {"id":"chat-1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ],
      ],
      [
        "openrouter",
        FORMATS.OPENAI,
        "anthropic/claude-sonnet-4.6",
        [
          'data: {"id":"or-1","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"plan","content":"Answer"},"finish_reason":null}]}\n\n',
          'data: {"id":"or-1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ],
      ],
      [
        "claude",
        FORMATS.CLAUDE,
        "claude-sonnet-4-6",
        [
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","role":"assistant","model":"claude-sonnet-4-6"}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude ok"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ],
      ],
      [
        "gemini",
        FORMATS.GEMINI,
        "gemini-2.5-flash",
        [
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Gemini ok"}]},"finishReason":"STOP"}]}\n\n',
        ],
      ],
    ]) {
      const upstreamStream = new ReadableStream({
        start(controller) {
          const enc = new TextEncoder();
          for (const line of sseLines) controller.enqueue(enc.encode(line));
          controller.close();
        },
      });
      const providerResponse = new Response(upstreamStream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
      const res = await handleStreamingResponse({
        providerResponse,
        provider,
        model,
        sourceFormat: FORMATS.OPENAI,
        targetFormat,
        body: { model, stream: true, messages: [{ role: "user", content: "hi" }] },
        stream: true,
        requestStartTime: Date.now(),
        connectionId: "conn",
        apiKey: "sk-x",
        clientRawRequest: {
          endpoint: "/v1/chat/completions",
          headers: { [RESPONSES_COMMENTARY_HEADER]: "reasoning" },
        },
        streamController: createStreamController(),
        onStreamComplete: vi.fn(),
        reqTag: "noop",
        routeResponsesCommentaryToReasoning: true,
      });

      expect(res.success).toBe(true);
      expect(shouldCountReasoningAsContent(res.response)).toBe(false);
      const out = await readStream(res.response);
      expect(out).not.toBe("");
      if (provider === "openai" || provider === "claude" || provider === "gemini") {
        expect(out).not.toContain("reasoning_content");
      }
    }

    // Responses upstream emitting final_answer / phaseless messages stays 100% in delta.content
    const normalResponsesSSE = responsesSSE([
      { type: "response.created", response: { id: "resp_norm", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { id: "m_final", type: "message", role: "assistant", phase: "final_answer", content: [] } },
      { type: "response.output_text.delta", item_id: "m_final", output_index: 0, delta: "Final only" },
      { type: "response.output_item.done", output_index: 0, item: msgItem("m_final", "Final only", "final_answer") },
      { type: "response.output_item.added", output_index: 1, item: { id: "m_plain", type: "message", role: "assistant", content: [] } },
      { type: "response.output_text.delta", item_id: "m_plain", output_index: 1, delta: " + plain" },
      { type: "response.output_item.done", output_index: 1, item: msgItem("m_plain", " + plain") },
      { type: "response.completed", response: { id: "resp_norm", status: "completed" } },
    ]);
    const responsesOut = await readStream(
      (await handleStreamingResponse({
        providerResponse: new Response(normalResponsesSSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
        provider: "codex",
        model: "gpt-6.1-sol",
        sourceFormat: FORMATS.OPENAI,
        targetFormat: FORMATS.OPENAI_RESPONSES,
        body: { model: "gpt-6.1-sol", stream: true, messages: [{ role: "user", content: "hi" }] },
        stream: true,
        requestStartTime: Date.now(),
        connectionId: "conn",
        apiKey: "sk-x",
        clientRawRequest: {
          endpoint: "/v1/chat/completions",
          headers: { [RESPONSES_COMMENTARY_HEADER]: "reasoning" },
        },
        streamController: createStreamController(),
        onStreamComplete: vi.fn(),
        reqTag: "noop-resp",
        routeResponsesCommentaryToReasoning: true,
      })).response
    );
    expect(responsesOut).toContain('"content":"Final only"');
    expect(responsesOut).toContain('"content":" + plain"');
    expect(responsesOut).not.toContain("reasoning_content");

    // Non-OpenAI sourceFormat never opts in even with header present
    for (const sourceFormat of [FORMATS.CLAUDE, FORMATS.OPENAI_RESPONSES, FORMATS.GEMINI]) {
      expect(
        shouldRouteResponsesCommentaryToReasoning({
          sourceFormat,
          headers: { [RESPONSES_COMMENTARY_HEADER]: "reasoning" },
        })
      ).toBe(false);
    }
  });
});
