import { describe, expect, it, vi } from "vitest";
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
const { scanSSEBuffer } = await import("../../open-sse/services/emptyFailover.js");
const { handleForcedSSEToJson } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");

function runChunks(events) {
  const state = {};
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

async function runSSETransform(events, sourceFormat = FORMATS.OPENAI) {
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
      "gpt-6.1-sol"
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

function forcedJsonCtx(raw, sourceFormat = FORMATS.OPENAI) {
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
    },
    trackDone: vi.fn(),
    appendLog: vi.fn(),
  };
}

const msgItem = (id, text, phase) => ({
  id,
  type: "message",
  role: "assistant",
  ...(phase !== undefined ? { phase } : {}),
  content: [{ type: "output_text", text }],
});

describe("Responses API phase:commentary/analysis streaming translation", () => {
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

    // End-to-end SSE transform + combo empty-failover scanner treats commentary-only as sawContent:false
    const sseOut = await runSSETransform(events, FORMATS.OPENAI);
    const scan = scanSSEBuffer(sseOut);
    expect(scan.sawContent).toBe(false);
    expect(scan.finishReason).toBe("stop");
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

  it("routes commentary + tool_calls into reasoning_content and tool_calls with finish_reason:tool_calls", () => {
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
      // Unclosed commentary item followed directly by a function_call item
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

  it("pivots commentary to thinking_delta and final_answer to text_delta for Claude clients", () => {
    const state = initState(FORMATS.CLAUDE);
    const events = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_c1", output_index: 0, delta: "Checking..." },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: msgItem("msg_c1", "Checking...", "commentary"),
      },
      {
        type: "response.completed",
        response: { status: "completed", usage: { input_tokens: 10, output_tokens: 5 } },
      },
    ];

    const out = [];
    for (const ev of events) {
      out.push(...translateResponse(FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE, ev, state));
    }
    const flushed = translateResponse(FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE, null, state);
    if (flushed) out.push(...flushed);

    const thinking = out
      .filter((e) => e?.type === "content_block_delta" && e.delta?.type === "thinking_delta")
      .map((e) => e.delta.thinking)
      .join("");
    const text = out
      .filter((e) => e?.type === "content_block_delta" && e.delta?.type === "text_delta")
      .map((e) => e.delta.text)
      .join("");
    const stopReason = out.find((e) => e?.type === "message_delta")?.delta?.stop_reason;

    expect(thinking).toBe("Checking...");
    expect(text).toBe("");
    expect(stopReason).toBe("end_turn");

    // Also check commentary + final_answer pivot
    const state2 = initState(FORMATS.CLAUDE);
    const events2 = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_c1", type: "message", role: "assistant", phase: "commentary", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_c1", output_index: 0, delta: "Working..." },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { id: "msg_f1", type: "message", role: "assistant", phase: "final_answer", content: [] },
      },
      { type: "response.output_text.delta", item_id: "msg_f1", output_index: 1, delta: "Final reply" },
      {
        type: "response.completed",
        response: { status: "completed", usage: { input_tokens: 10, output_tokens: 8 } },
      },
    ];
    const out2 = [];
    for (const ev of events2) {
      out2.push(...translateResponse(FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE, ev, state2));
    }
    const thinking2 = out2
      .filter((e) => e?.type === "content_block_delta" && e.delta?.type === "thinking_delta")
      .map((e) => e.delta.thinking)
      .join("");
    const text2 = out2
      .filter((e) => e?.type === "content_block_delta" && e.delta?.type === "text_delta")
      .map((e) => e.delta.text)
      .join("");
    expect(thinking2).toBe("Working...");
    expect(text2).toBe("Final reply");
  });
});

describe("Responses API recoverOutputItem phase handling (no output_text.delta)", () => {
  it("recovers commentary-only completed.output into reasoning_content", () => {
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

  it("recovers analysis-only completed.output into reasoning_content", () => {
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

  it("recovers commentary + final_answer from completed.output into reasoning_content and content", () => {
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

  it("recovers commentary + function_call from completed.output with finish_reason:tool_calls", () => {
    const { chunks } = runChunks([
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            msgItem("m1", "Let me run ls", "commentary"),
            { id: "fc_1", type: "function_call", call_id: "c1", name: "ls", arguments: "{}" },
          ],
        },
      },
    ]);
    const summary = collectChatDeltas(chunks);
    expect(summary.reasoning).toBe("Let me run ls");
    expect(summary.content).toBe("");
    expect(summary.toolCalls).toEqual([{ index: 0, id: "c1", name: "ls", arguments: "{}" }]);
    expect(summary.finishReason).toBe("tool_calls");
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
  it("routes commentary-only output into reasoning_content with empty content for OpenAI Chat client", async () => {
    const raw = responsesSSE([
      { type: "response.created", response: { id: "resp_1", created_at: 1700000000 } },
      { type: "response.output_item.done", output_index: 0, item: msgItem("m1", "Vou verificar agora...", "commentary") },
      { type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 10, output_tokens: 4 } } },
    ]);
    const result = await handleForcedSSEToJson(forcedJsonCtx(raw, FORMATS.OPENAI));
    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.choices[0].message.content).toBe("");
    expect(json.choices[0].message.reasoning_content).toBe("Vou verificar agora...");
    expect(json.choices[0].finish_reason).toBe("stop");
  });

  it("routes commentary + function_call into reasoning_content and tool_calls with content:null", async () => {
    const raw = responsesSSE([
      { type: "response.created", response: { id: "resp_2", created_at: 1700000000 } },
      { type: "response.output_item.done", output_index: 0, item: msgItem("m1", "Running tool", "commentary") },
      { type: "response.output_item.done", output_index: 1, item: { id: "fc_1", type: "function_call", call_id: "c1", name: "read", arguments: '{"p":"a"}' } },
      { type: "response.completed", response: { id: "resp_2", status: "completed", usage: { input_tokens: 10, output_tokens: 8 } } },
    ]);
    const result = await handleForcedSSEToJson(forcedJsonCtx(raw, FORMATS.OPENAI));
    const json = await result.response.json();
    expect(json.choices[0].message.content).toBeNull();
    expect(json.choices[0].message.reasoning_content).toBe("Running tool");
    expect(json.choices[0].message.tool_calls).toHaveLength(1);
    expect(json.choices[0].finish_reason).toBe("tool_calls");
  });

  it("separates commentary and final_answer into reasoning_content and content", async () => {
    const raw = responsesSSE([
      { type: "response.created", response: { id: "resp_3", created_at: 1700000000 } },
      { type: "response.output_item.done", output_index: 0, item: msgItem("m1", "Step 1 narration", "commentary") },
      { type: "response.output_item.done", output_index: 1, item: msgItem("m2", "Final result", "final_answer") },
      { type: "response.completed", response: { id: "resp_3", status: "completed", usage: { input_tokens: 10, output_tokens: 10 } } },
    ]);
    const result = await handleForcedSSEToJson(forcedJsonCtx(raw, FORMATS.OPENAI));
    const json = await result.response.json();
    expect(json.choices[0].message.content).toBe("Final result");
    expect(json.choices[0].message.reasoning_content).toBe("Step 1 narration");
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

  it("maps commentary to thinking block and final_answer to text block for Claude JSON clients", async () => {
    const raw = responsesSSE([
      { type: "response.created", response: { id: "resp_6", created_at: 1700000000 } },
      { type: "response.output_item.done", output_index: 0, item: msgItem("m1", "Thinking aloud", "commentary") },
      { type: "response.output_item.done", output_index: 1, item: msgItem("m2", "Clean answer", "final_answer") },
      { type: "response.completed", response: { id: "resp_6", status: "completed", usage: { input_tokens: 5, output_tokens: 5 } } },
    ]);
    const result = await handleForcedSSEToJson(forcedJsonCtx(raw, FORMATS.CLAUDE));
    const json = await result.response.json();
    expect(json.content).toEqual([
      { type: "thinking", thinking: "Thinking aloud" },
      { type: "text", text: "Clean answer" },
    ]);
    expect(json.stop_reason).toBe("end_turn");
  });
});
