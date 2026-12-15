import { describe, it, expect } from "vitest";
import { injectCustomPrompt } from "../../open-sse/rtk/customPrompt.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { ROLE } from "../../open-sse/translator/schema/roles.js";

const SEP = "\n\n";

describe("injectCustomPrompt", () => {
  it("does nothing when the prompt is empty or blank", () => {
    const body = { messages: [{ role: ROLE.USER, content: "hi" }] };
    expect(injectCustomPrompt(body, FORMATS.OPENAI, "")).toBe(false);
    expect(injectCustomPrompt(body, FORMATS.OPENAI, "   \n\t")).toBe(false);
    expect(injectCustomPrompt(body, FORMATS.OPENAI, undefined)).toBe(false);
    expect(body.messages).toEqual([{ role: ROLE.USER, content: "hi" }]);
  });

  it("appends the prompt to an existing system message", () => {
    const body = {
      messages: [
        { role: ROLE.SYSTEM, content: "hello" },
        { role: ROLE.USER, content: "hi" },
      ],
    };
    expect(injectCustomPrompt(body, FORMATS.OPENAI, "MY PROMPT")).toBe(true);
    expect(body.messages[0].content).toBe(`hello${SEP}MY PROMPT`);
  });

  it("creates a system message when none exists", () => {
    const body = { messages: [{ role: ROLE.USER, content: "hi" }] };
    injectCustomPrompt(body, FORMATS.OPENAI, "MY PROMPT");
    expect(body.messages[0]).toEqual({ role: ROLE.SYSTEM, content: "MY PROMPT" });
  });

  it("is idempotent for the same prompt", () => {
    const body = { messages: [{ role: ROLE.SYSTEM, content: "hello" }] };
    injectCustomPrompt(body, FORMATS.OPENAI, "MY PROMPT");
    injectCustomPrompt(body, FORMATS.OPENAI, "MY PROMPT");
    expect(body.messages[0].content).toBe(`hello${SEP}MY PROMPT`);
  });

  it("lands in the Claude system field, not messages[]", () => {
    const body = {
      system: "hello",
      messages: [{ role: ROLE.USER, content: "hi" }],
    };
    injectCustomPrompt(body, FORMATS.CLAUDE, "MY PROMPT");
    expect(body.system).toBe(`hello${SEP}MY PROMPT`);
    expect(body.messages).toEqual([{ role: ROLE.USER, content: "hi" }]);
  });

  it("lands in the Gemini systemInstruction field", () => {
    const body = { contents: [{ role: ROLE.USER, parts: [{ text: "hi" }] }] };
    injectCustomPrompt(body, FORMATS.GEMINI, "MY PROMPT");
    expect(body.systemInstruction).toEqual({ parts: [{ text: "MY PROMPT" }] });
  });

  it("lands in the Responses instructions field", () => {
    const body = { instructions: "hello", input: [] };
    injectCustomPrompt(body, FORMATS.OPENAI_RESPONSES, "MY PROMPT");
    expect(body.instructions).toBe(`hello${SEP}MY PROMPT`);
  });

  it("prepends few-shot pairs across OpenAI, Gemini, and Responses formats", () => {
    const pairs = [{ user: "u1", assistant: "a1" }];

    const openai = {
      messages: [
        { role: ROLE.SYSTEM, content: "sys" },
        { role: ROLE.USER, content: "real" },
      ],
    };
    expect(injectCustomPrompt(openai, FORMATS.OPENAI, "", pairs)).toBe(true);
    expect(openai.messages.map((m) => [m.role, m.content])).toEqual([
      [ROLE.SYSTEM, "sys"],
      [ROLE.USER, "u1"],
      [ROLE.ASSISTANT, "a1"],
      [ROLE.USER, "real"],
    ]);

    const gemini = { contents: [{ role: ROLE.USER, parts: [{ text: "real" }] }] };
    expect(injectCustomPrompt(gemini, FORMATS.GEMINI, "", pairs)).toBe(true);
    expect(gemini.contents).toEqual([
      { role: ROLE.USER, parts: [{ text: "u1" }] },
      { role: "model", parts: [{ text: "a1" }] },
      { role: ROLE.USER, parts: [{ text: "real" }] },
    ]);

    const responses = { input: "real" };
    expect(injectCustomPrompt(responses, FORMATS.OPENAI_RESPONSES, "", pairs)).toBe(true);
    expect(responses.input).toHaveLength(3);
    expect(responses.input[0].role).toBe(ROLE.USER);
    expect(responses.input[1].role).toBe(ROLE.ASSISTANT);
    expect(responses.input[2].role).toBe(ROLE.USER);
  });

  it("skips pair injection when previous_response_id or conversation is set", () => {
    const pairs = [{ user: "u1", assistant: "a1" }];
    const withPrev = { previous_response_id: "resp_1", input: "hi" };
    expect(injectCustomPrompt(withPrev, FORMATS.OPENAI_RESPONSES, "", pairs)).toBe(false);
    expect(withPrev.input).toBe("hi");

    const withConv = { conversation: "conv_1", input: "hi" };
    expect(injectCustomPrompt(withConv, FORMATS.OPENAI_RESPONSES, "", pairs)).toBe(false);
    expect(withConv.input).toBe("hi");
  });

  it("skips pair injection when first non-system item is a tool result", () => {
    const pairs = [{ user: "u1", assistant: "a1" }];
    const body = { messages: [{ role: ROLE.TOOL, content: "ok" }] };
    expect(injectCustomPrompt(body, FORMATS.OPENAI, "", pairs)).toBe(false);
    expect(body.messages).toHaveLength(1);
  });

  it("fails open and returns false on malformed input", () => {
    const throwingBody = new Proxy({}, {
      get() { throw new Error("boom"); },
    });
    expect(injectCustomPrompt(throwingBody, FORMATS.COMMANDCODE, "MY PROMPT")).toBe(false);
  });
});
