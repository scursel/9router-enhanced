import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {})
}));

const { parseSSEToOpenAIResponse } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");

// SubQ Savant streams vendor-shaped reasoning: null `reasoning` deltas while it
// thinks, the encrypted reasoning token alongside the final content delta, and a
// trailing usage chunk that carries completion_tokens_details.reasoning_tokens.
// The SSE→JSON assembly must pass the usage object through untouched (the
// dashboard Detect probe reads usage.completion_tokens_details.reasoning_tokens
// to decide "this model reasons") and collect the vendor reasoning text.
const SUBQ_SSE = [
  'data: {"id":"chatcmpl-subq","object":"chat.completion.chunk","created":1,"model":"subq-savant-1.4","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}',
  'data: {"id":"chatcmpl-subq","object":"chat.completion.chunk","created":1,"model":"subq-savant-1.4","choices":[{"index":0,"delta":{"reasoning":null},"finish_reason":null}]}',
  'data: {"id":"chatcmpl-subq","object":"chat.completion.chunk","created":1,"model":"subq-savant-1.4","choices":[{"index":0,"delta":{"reasoning":null},"finish_reason":null}]}',
  'data: {"id":"chatcmpl-subq","object":"chat.completion.chunk","created":1,"model":"subq-savant-1.4","choices":[{"index":0,"delta":{"content":"42","reasoning":"rt1.0.encrypted-token"},"finish_reason":"stop"}]}',
  'data: {"id":"chatcmpl-subq","object":"chat.completion.chunk","created":1,"model":"subq-savant-1.4","choices":[{"index":0,"delta":{},"finish_reason":null}],"usage":{"prompt_tokens":116,"completion_tokens":20,"total_tokens":136,"prompt_tokens_details":{"cached_tokens":0},"completion_tokens_details":{"reasoning_tokens":17}}}',
  "data: [DONE]",
].join("\n\n");

describe("SubQ Savant SSE→JSON assembly (non-streaming client)", () => {
  it("passes the trailing usage through untouched, including reasoning token details", () => {
    const parsed = parseSSEToOpenAIResponse(SUBQ_SSE, "subq-savant-1.4");
    expect(parsed.usage).toEqual({
      prompt_tokens: 116,
      completion_tokens: 20,
      total_tokens: 136,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 17 },
    });
  });

  it("collects the vendor `reasoning` delta into reasoning_content", () => {
    const parsed = parseSSEToOpenAIResponse(SUBQ_SSE, "subq-savant-1.4");
    const message = parsed.choices[0].message;
    expect(message.content).toBe("42");
    expect(message.reasoning_content).toBe("rt1.0.encrypted-token");
    expect(parsed.choices[0].finish_reason).toBe("stop");
  });
});
