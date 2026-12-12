// OpenAI → Gemini / Cursor / CommandCode request translation.
import { describe, it, expect } from "vitest";
import "./registerAll.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const O2G = (body) => translateRequest(FORMATS.OPENAI, FORMATS.GEMINI, "m", body, true, null, "gemini");
const O2C = (body) => translateRequest(FORMATS.OPENAI, FORMATS.CURSOR, "m", body, true, null, "cursor");
const O2CC = (body) => translateRequest(FORMATS.OPENAI, FORMATS.COMMANDCODE, "m", body, true, null, "commandcode");

describe("OpenAI → Gemini", () => {
  // openai-to-gemini.js — every system message overwrote systemInstruction,
  // so only the last was kept. Now accumulated into ordered parts (fixed).
  it("multiple system messages are all kept", () => {
    const out = O2G({
      messages: [
        { role: "system", content: "RULE_ONE" },
        { role: "system", content: "RULE_TWO" },
        { role: "user", content: "hi" },
      ],
    });
    expect(JSON.stringify(out.systemInstruction), "earlier system lost").toContain("RULE_ONE");
  });
});

describe("OpenAI → Cursor", () => {
  // openai-to-cursor.js — image_url parts are dropped because neither Cursor
  // wire can carry a user-turn visual attachment: AgentService user_message
  // is text-only (executors/cursor.js reads only text parts) and the legacy
  // ChatService ConversationMessage has no image field (MSG_CONTENT string).
  // Stashing bytes on messages[].images would simulate support no executor
  // reads — so the translator emits no image payload at all. KNOWN LIMITATION
  // (executor-owned): the assertion below is the contract a future executor
  // protobuf image field would have to satisfy.
  it.fails("image bytes reach a wire-consumable Cursor payload", () => {
    const out = O2C({
      messages: [{ role: "user", content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ] }],
    });
    expect(JSON.stringify(out), "image dropped").toContain("AAAA");
  });

  // Guards the no-simulated-support contract: text survives, no phantom
  // images field, and no invalid payload is sent downstream.
  it("keeps companion text and emits no ignored images field", () => {
    const out = O2C({
      messages: [{ role: "user", content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ] }],
    });
    expect(out.messages?.[0]).toEqual({ role: "user", content: "look" });
    expect(out.messages?.[0], "executor ignores messages[].images — must not emit it").not.toHaveProperty("images");
  });

  // openai-to-cursor.js — max_tokens was hardcoded to 32000 regardless of the
  // client value. Now forwarded (floored; DEFAULT_MIN_TOKENS when invalid).
  it("respects client max_tokens", () => {
    const out = O2C({ max_tokens: 200, messages: [{ role: "user", content: "hi" }] });
    expect(out.max_tokens).toBe(200);
  });

  // Fractional limits must floor to a usable integer. A fraction in (0, 1)
  // floors to 0 — not a usable limit — so the translator must keep the
  // DEFAULT_MIN_TOKENS floor rather than emit max_tokens 0.
  it.each([
    [200.9, 200, "fraction floors down"],
    [0.5, 32000, "fraction flooring to 0 keeps the default floor"],
  ])("fractional client max_tokens %s → %s (%s)", (input, expected) => {
    const out = O2C({ max_tokens: input, messages: [{ role: "user", content: "hi" }] });
    expect(out.max_tokens).toBe(expected);
  });
});

describe("OpenAI → CommandCode", () => {
  it("malformed tool arguments are not silently emptied", () => {
    const out = O2CC({
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: "", tool_calls: [
          { id: "c1", type: "function", function: { name: "f", arguments: "{bad" } },
        ] },
        { role: "tool", tool_call_id: "c1", content: "r" },
      ],
    });
    const asst = out.params.messages.find((m) => m.role === "assistant");
    const call = asst.content.find((b) => b.type === "tool-call");
    expect(Object.keys(call.input).length, "arguments preserved").toBeGreaterThan(0);
  });

  it("image content is preserved as native CommandCode image blocks", () => {
    const out = O2CC({
      messages: [{ role: "user", content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,BBBB" } },
      ] }],
    });
    expect(JSON.stringify(out)).toContain("BBBB");
    expect(JSON.stringify(out)).not.toContain("[image omitted]");
    expect(out.params.messages[0].content).toEqual([
      { type: "text", text: "look" },
      { type: "image", image: "data:image/png;base64,BBBB", mimeType: "image/png", mediaType: "image/png" },
    ]);
  });
});
