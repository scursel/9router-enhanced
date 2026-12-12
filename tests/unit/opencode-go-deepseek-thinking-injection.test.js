/**
 * opencode-go DeepSeek models on the claude→claude /messages passthrough need
 * the same thinking-block handling as the official deepseek provider (#3332):
 * keep existing thinking blocks verbatim, and inject an UNSIGNED placeholder
 * on tool_use turns that carry none while thinking is enabled — upstream 400s
 * with "The content[].thinking in the thinking mode must be passed back to the
 * API" otherwise. The gate is model-based because opencode-go also serves
 * non-DeepSeek models over /messages (minimax, qwen) that must stay untouched.
 *
 * Signed placeholders were also accepted live (2026-08-15, opencode.go /messages),
 * but unsigned mirrors the official deepseek provider behavior exactly.
 *
 * The same pass-back duty applies on the openai-responses transport: clients
 * replaying reasoning-bearing sessions send a Responses `input[]` array, which
 * injectReasoningContent historically never touched (it only rewrote
 * body.messages). The executable tests below lock the Responses coverage:
 * one non-empty reasoning item per uncovered assistant turn, Codex-shaped
 * replays preserved verbatim.
 */
import { describe, it, expect } from "vitest";
import { prepareClaudeRequest } from "../../open-sse/translator/formats/claude.js";
import { injectReasoningContent } from "../../open-sse/utils/reasoningContentInjector.js";
import { OpenCodeGoExecutor } from "../../open-sse/executors/opencode-go.js";

function makeBody(model) {
  return {
    model,
    max_tokens: 2048,
    thinking: { type: "enabled", budget_tokens: 1024 },
    messages: [
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "get_weather",
            input: { city: "Paris" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "18C" },
        ],
      },
    ],
  };
}

function firstBlock(body) {
  return body.messages[0].content[0];
}

describe("prepareClaudeRequest — opencode-go DeepSeek thinking pass-back", () => {
  it.each(["enabled", "adaptive"])("injects an unsigned thinking placeholder when thinking is %s", (type) => {
    const body = makeBody("opencode-go/deepseek-v4.1-flash");
    body.thinking = type === "adaptive" ? { type } : body.thinking;
    const out = prepareClaudeRequest(
      body,
      "opencode-go",
    );

    const block = firstBlock(out);
    expect(block.type).toBe("thinking");
    expect(block.signature).toBeUndefined();
    expect(out.messages[0].content).toHaveLength(2); // placeholder + tool_use
  });

  it("does not inject a thinking placeholder when thinking is disabled", () => {
    const body = makeBody("opencode-go/deepseek-v4.1-flash");
    body.thinking = { type: "disabled" };
    const out = prepareClaudeRequest(body, "opencode-go");
    expect(firstBlock(out).type).toBe("tool_use");
  });

  it("keeps an existing thinking block verbatim (no re-sign, no duplicate)", () => {
    const body = makeBody("opencode-go/deepseek-v4-flash");
    const realThinking = {
      type: "thinking",
      thinking: "actual reasoning",
      signature: "sig_from_upstream",
    };
    body.messages[0].content.unshift(realThinking);

    const out = prepareClaudeRequest(body, "opencode-go");

    const thinking = out.messages[0].content.filter(
      (b) => b.type === "thinking",
    );
    expect(thinking).toHaveLength(1);
    expect(thinking[0]).toEqual(realThinking);
  });

  it("leaves non-DeepSeek opencode-go models untouched (minimax rides /messages too)", () => {
    const out = prepareClaudeRequest(
      makeBody("opencode-go/minimax-m3"),
      "opencode-go",
    );

    expect(out.messages[0].content).toHaveLength(1); // tool_use only
    expect(firstBlock(out).type).toBe("tool_use");
  });

  it("official deepseek provider keeps injecting unsigned placeholders (regression)", () => {
    const out = prepareClaudeRequest(makeBody("deepseek-v4-pro"), "deepseek");

    const block = firstBlock(out);
    expect(block.type).toBe("thinking");
    expect(block.signature).toBeUndefined();
  });
});

describe("injectReasoningContent — openai-responses input[] for DeepSeek models (#3332)", () => {
  const userMsg = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "Think step by step about 17 + 26." }],
  };
  const assistantMsg = {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "43" }],
  };
  const fnCall = {
    type: "function_call",
    call_id: "call_1",
    name: "get_weather",
    arguments: '{"city":"Paris"}',
  };
  const fnOut = {
    type: "function_call_output",
    call_id: "call_1",
    output: "18C",
  };

  function inject(provider, model, input) {
    return injectReasoningContent({
      provider,
      model,
      body: { model, input: structuredClone(input) },
    });
  }

  const reasoningItems = (body) => (body.input || []).filter((i) => i?.type === "reasoning");

  it("injects a placeholder reasoning item before an uncovered assistant message", () => {
    const out = inject("opencode-go", "deepseek-v4.1-flash", [userMsg, assistantMsg]);

    const items = reasoningItems(out);
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual({
      type: "reasoning",
      summary: [{ type: "summary_text", text: "." }],
    });
    // Placeholder lands immediately before the assistant turn it covers.
    const idx = out.input.findIndex((i) => i?.type === "reasoning");
    expect(out.input[idx + 1]).toEqual(assistantMsg);
  });

  it("injects one placeholder for a whole assistant group (message + tool loop)", () => {
    const out = inject("opencode-go", "deepseek-v4-flash", [userMsg, assistantMsg, fnCall, fnOut]);

    expect(reasoningItems(out)).toHaveLength(1);
    // No item is dropped or reordered — one insertion only.
    expect(out.input).toHaveLength(5);
  });

  it("preserves a Codex-shaped reasoning item verbatim (no duplicate, no rewrite)", () => {
    const codexReasoning = {
      type: "reasoning",
      summary: [{ type: "summary_text", text: "real summary" }],
      encrypted_content: "ENC_SYNTHETIC",
    };
    const out = inject("opencode-go", "deepseek-v4-flash", [userMsg, codexReasoning, assistantMsg]);

    expect(reasoningItems(out)).toHaveLength(1);
    expect(reasoningItems(out)[0]).toEqual(codexReasoning);
  });
});

describe("injectReasoningContent — Responses input[] guard rails (compat)", () => {
  function inject(provider, model, input) {
    return injectReasoningContent({
      provider,
      model,
      body: { model, input: structuredClone(input) },
    });
  }

  const userMsg = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "hi" }],
  };

  it("is idempotent: a second run adds nothing", () => {
    const once = inject("opencode-go", "deepseek-v4-flash", [
      userMsg,
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] },
    ]);
    const twice = injectReasoningContent({
      provider: "opencode-go",
      model: "deepseek-v4-flash",
      body: once,
    });
    expect(twice.input).toEqual(once.input);
  });

  it("treats encrypted_content-only reasoning as coverage (continuity blob kept)", () => {
    const blob = { type: "reasoning", encrypted_content: "ENC_SYNTHETIC" };
    const out = inject("opencode-go", "deepseek-v4-flash", [
      userMsg,
      blob,
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] },
    ]);
    const reasoning = out.input.filter((i) => i?.type === "reasoning");
    expect(reasoning).toEqual([blob]);
  });

  it("does not treat an empty reasoning shell as coverage", () => {
    const out = inject("opencode-go", "deepseek-v4-flash", [
      userMsg,
      { type: "reasoning", summary: [] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] },
    ]);
    expect(out.input.filter((i) => i?.type === "reasoning")).toHaveLength(2);
  });

  it("leaves non-DeepSeek responses models and the Codex provider untouched", () => {
    const assistantMsg = {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "hi" }],
    };
    const spark = inject("opencode-go", "muse-spark-1.3", [userMsg, assistantMsg]);
    expect(spark.input).toHaveLength(2);
    const gpt = inject("codex", "gpt-5.5", [userMsg, assistantMsg]);
    expect(gpt.input).toHaveLength(2);
  });

  it("survives OpenCodeGoExecutor dispatch for a DeepSeek Responses body", () => {
    const executor = new OpenCodeGoExecutor();
    const out = executor.transformRequest("deepseek-v4-flash", {
      model: "deepseek-v4-flash",
      input: structuredClone([
        userMsg,
        {
          type: "function_call",
          call_id: "call_1",
          name: "get_weather",
          arguments: '{"city":"Paris"}',
        },
        { type: "function_call_output", call_id: "call_1", output: "18C" },
      ]),
    });
    const reasoning = (out.input || []).filter((i) => i?.type === "reasoning");
    expect(reasoning).toHaveLength(1);
    expect(reasoning[0]).toEqual({
      type: "reasoning",
      summary: [{ type: "summary_text", text: "." }],
    });
  });
});
