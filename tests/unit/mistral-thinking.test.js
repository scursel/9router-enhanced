import { describe, it, expect } from "vitest";
import { createPassthroughStreamWithLogger, createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";
import { parseSSEToOpenAIResponse } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { translateNonStreamingResponse, handleNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { normalizeMistralContent } from "../../open-sse/translator/concerns/reasoning.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { aggregateComboCapabilities, getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import "../translator/registerAll.js";

const delta = { content: [{ type: "thinking", thinking: [{ type: "text", text: "think" }], closed: true }, { type: "text", text: "answer" }] };
const chunk = { id: "chatcmpl-12345678", object: "chat.completion.chunk", model: "deepseek", choices: [{ index: 0, delta, finish_reason: null }] };
const end = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
const sse = [chunk, end].map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";

async function render(transform, data = sse) {
  const input = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(data)); c.close(); } });
  return await new Response(input.pipeThrough(transform)).text();
}

describe("Mistral reasoning requests and responses", () => {
  it("strips unsupported reasoning history after injection for strict providers", () => {
    const model = "deepseek-v4-1-flash-1017";
    const messages = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "assistant", content: "answer", reasoning_content: "prior thought", reasoning: "alt", reasoning_details: [{ text: "x" }] },
    ];
    for (const provider of ["mistral", "groq", "cerebras"]) {
      const out = new DefaultExecutor(provider).transformRequest(model, { model, messages: structuredClone(messages) });
      expect(out.messages).toEqual([
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "assistant", content: "answer" },
      ]);
    }
    const go = new DefaultExecutor("opencode-go").transformRequest(model, { model, messages: [messages[1]] });
    expect(go.messages[0].reasoning_content).toBe(" ");
  });

  it("sends openai reasoning_effort without vendor thinking fields and clamps per-model values", () => {
    // DeepSeek on Mistral: supported ['none', 'low', 'high', 'xhigh', 'max']
    const deepseekExpected = {
      none: "none",
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "xhigh",
      max: "max",
      ultra: "max",
    };
    for (const [input, expected] of Object.entries(deepseekExpected)) {
      const body = { reasoning_effort: input };
      applyThinking(FORMATS.OPENAI, "deepseek-v4-1-flash-1017", body, "mistral");
      expect(body).toEqual({ reasoning_effort: expected });
    }

    // GLM-5.3 / GLM-5.3-Flash / GLM-latest on Mistral: supported ['low', 'high', 'max'] (cannot disable)
    const glmExpected = {
      none: "low",
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
      max: "max",
      ultra: "max",
    };
    for (const model of ["zai-glm-5-3", "zai-glm-5-3-flash", "zai-glm-latest"]) {
      for (const [input, expected] of Object.entries(glmExpected)) {
        const body = { reasoning_effort: input };
        applyThinking(FORMATS.OPENAI, model, body, "mistral");
        expect(body).toEqual({ reasoning_effort: expected });
      }
      // Adaptive/auto effort omits reasoning_effort so Mistral default applies
      const autoBody = { thinking: { type: "adaptive" } };
      applyThinking(FORMATS.OPENAI, model, autoBody, "mistral");
      expect(autoBody).toEqual({});
    }
  });

  it("clamps Mistral 5 Nano/Flash and their official 5-0 aliases to low/high/max", () => {
    const expected = {
      none: "low",
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
      max: "max",
      ultra: "max",
    };
    for (const model of ["mistral-5-nano", "mistral-5-flash", "mistral-5-0-nano", "mistral-5-0-flash"]) {
      for (const [input, effort] of Object.entries(expected)) {
        const body = { reasoning_effort: input };
        applyThinking(FORMATS.OPENAI, model, body, "mistral");
        expect(body).toEqual({ reasoning_effort: effort });
      }
      expect(getThinkingLevels("mistral", model)).toEqual(["low", "high", "max"]);
      expect(getCapabilitiesForModel("mistral", model)).toMatchObject({
        vision: true,
        pdf: true,
        reasoning: true,
        thinkingCanDisable: false,
        contextWindow: 1048576,
        maxOutput: 256000,
      });
      expect(aggregateComboCapabilities([`mistral/${model}`]).thinkingCanDisable).toBe(false);
    }
  });

  it("streams thinking and text to Claude", async () => {
    const out = await render(createSSETransformStreamWithLogger(FORMATS.OPENAI, FORMATS.CLAUDE, "mistral"));
    expect(out).toContain('"thinking":"think"');
    expect(out).toContain('"text":"answer"');
  });

  it("streams reasoning_content and text to OpenAI clients", async () => {
    const out = await render(createPassthroughStreamWithLogger("mistral"));
    expect(out).toContain('"reasoning_content":"think"');
    expect(out).toContain('"content":"answer"');
  });

  it("normalizes a final SSE chunk without a newline", async () => {
    const tail = `data: ${JSON.stringify(chunk)}`;
    const openai = await render(createPassthroughStreamWithLogger("mistral"), tail);
    const claude = await render(createSSETransformStreamWithLogger(FORMATS.OPENAI, FORMATS.CLAUDE, "mistral"), tail);
    expect(openai).toContain('"reasoning_content":"think"');
    expect(claude).toContain('"thinking":"think"');
    expect(claude).toContain('"text":"answer"');
  });

  it("aggregates forced SSE with reasoning and text", () => {
    const result = parseSSEToOpenAIResponse(sse, "deepseek", "mistral");
    expect(result.choices[0].message).toMatchObject({ content: "answer", reasoning_content: "think" });
  });

  it("preserves reasoning alongside text in non-stream OpenAI responses", async () => {
    const providerResponse = new Response(JSON.stringify({ choices: [{ message: { role: "assistant", ...delta }, finish_reason: "stop" }] }), { headers: { "Content-Type": "application/json" } });
    const result = await handleNonStreamingResponse({ providerResponse, provider: "mistral", model: "deepseek", sourceFormat: FORMATS.OPENAI, targetFormat: FORMATS.OPENAI, body: {}, requestStartTime: Date.now(), reqLogger: { logProviderResponse() {}, logConvertedResponse() {} }, trackDone() {}, appendLog() {} });
    const out = await result.response.json();
    expect(out.choices[0].message).toMatchObject({ content: "answer", reasoning_content: "think" });
  });

  it("translates normalized non-stream messages to Claude", () => {
    const message = normalizeMistralContent({ role: "assistant", ...delta });
    const result = translateNonStreamingResponse({ model: "deepseek", choices: [{ message, finish_reason: "stop" }] }, FORMATS.OPENAI, FORMATS.CLAUDE);
    expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "thinking", thinking: "think" }), expect.objectContaining({ type: "text", text: "answer" })]));
  });

  it("publishes 1M context and accurate vision/reasoning caps for hyphenated Mistral GLM and DeepSeek ids", () => {
    expect(getCapabilitiesForModel("mistral", "zai-glm-5-3")).toMatchObject({
      contextWindow: 1048576,
      maxOutput: 128000,
      reasoning: true,
      thinkingCanDisable: false,
      vision: false,
    });
    expect(getCapabilitiesForModel("mistral", "zai-glm-5-3-flash")).toMatchObject({
      contextWindow: 1048576,
      maxOutput: 128000,
      reasoning: true,
      thinkingCanDisable: false,
      vision: true,
    });
    expect(getCapabilitiesForModel("mistral", "deepseek-v4-1-flash-1017")).toMatchObject({
      contextWindow: 1048576,
      maxOutput: 128000,
      reasoning: true,
      vision: true,
    });
    expect(getCapabilitiesForModel("openrouter", "zai-glm-5-3")).toMatchObject({
      contextWindow: 1000000,
      thinkingCanDisable: false,
    });
  });
});
