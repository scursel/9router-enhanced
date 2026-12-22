// Real Codex CLI requests (OpenAI Responses API: { input:[], instructions }) → providers.
import { describe, it, expect } from "vitest";
import "./registerAll.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const R2O = (body) => translateRequest(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, "m", body, true, null, null);
const O2R = (body) => translateRequest(FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, "m", body, true, null, null);

describe("Codex CLI Responses → OpenAI", () => {
  // FIXED (openai-responses.js) — function_call with empty name used to create
  // an assistant skeleton with tool_calls: [], which Chat Completions rejects;
  // the batch is now left with no trace (no synthetic names are invented).
  it("assistant has no empty tool_calls array when all names are empty", () => {
    const out = R2O({
      input: [
        { type: "function_call", call_id: "c1", name: "", arguments: "{}" },
      ],
    });
    // No call survives → no assistant turn at all (inventing a name/placeholder
    // would only be rejected upstream); and no emitted message may carry an
    // empty tool_calls array, which Chat Completions rejects outright.
    const asst = out.messages.find((m) => m.role === "assistant" && m.tool_calls);
    expect(asst, "phantom assistant turn for a dropped call").toBeUndefined();
    for (const m of out.messages) {
      if (Array.isArray(m.tool_calls)) expect(m.tool_calls.length, "empty tool_calls[] produced").toBeGreaterThan(0);
    }
  });

  it("mixed batch keeps only the named function_call", () => {
    const out = R2O({
      input: [
        { type: "function_call", call_id: "c1", name: "", arguments: "{}" },
        { type: "function_call", call_id: "c2", name: "f", arguments: "{}" },
        { type: "function_call_output", call_id: "c2", output: "ok" },
      ],
    });
    const asst = out.messages.find((m) => m.role === "assistant" && m.tool_calls);
    expect(asst?.tool_calls?.length, "named call must survive the batch").toBe(1);
    expect(asst.tool_calls[0].function.name).toBe("f");
    expect(asst.tool_calls[0].id).toBe("c2");
  });

  it("function_call arguments end up as a string", () => {
    const out = R2O({
      input: [{ type: "function_call", call_id: "c1", name: "f", arguments: { a: 1 } }],
    });
    const asst = out.messages.find((m) => m.tool_calls);
    expect(typeof asst.tool_calls[0].function.arguments).toBe("string");
  });

  // FIXED (openai-responses.js) — input_image used to forward bare file_id
  // as a raw image_url; a Files-API id is not a fetchable URL and the sync
  // translator must not invent remote fetches, so file_id-only parts are
  // dropped (image_url string/objects still pass through untouched).
  it("input_image with file_id is not used as a raw url", () => {
    const out = R2O({
      input: [{ type: "message", role: "user", content: [
        { type: "input_image", file_id: "file-abc" },
      ] }],
    });
    const userMsg = out.messages.find((m) => m.role === "user");
    const img = Array.isArray(userMsg?.content) ? userMsg.content.find((c) => c.type === "image_url") : null;
    // A bare file_id is not a valid image URL
    expect(img?.image_url?.url === "file-abc").toBe(false);
    // file_id-only parts carry no transmittable bytes: the user turn must not
    // forward them as an image_url at all (the entry is inlined/dropped, never
    // re-emitted with the opaque files id).
    expect(JSON.stringify(out.messages)).not.toContain("file-abc");
  });
});

describe("OpenAI → Codex Responses (reverse)", () => {
  it("maps developer messages to Responses API instructions", () => {
    const out = O2R({
      messages: [
        { role: "developer", content: "Follow the project rules." },
        { role: "user", content: "Hello" },
      ],
    });

    expect(out.instructions).toBe("Follow the project rules.");
    expect(out.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "Hello" }] },
    ]);
  });

  // openai-responses.js:13 — clampCallId NOT applied on Responses→Chat; but here Chat→Responses must clamp
  it("call_id longer than 64 chars is clamped", () => {
    const longId = "call_" + "x".repeat(80);
    const out = O2R({
      messages: [
        { role: "assistant", content: null, tool_calls: [
          { id: longId, type: "function", function: { name: "f", arguments: "{}" } },
        ] },
        { role: "tool", tool_call_id: longId, content: "ok" },
      ],
    });
    const fc = out.input.find((i) => i.type === "function_call");
    expect(fc.call_id.length).toBeLessThanOrEqual(64);
  });
});

describe("Responses → OpenAI flat tool_choice (upstream prepareTools)", () => {
  it("flat {type:function, name} tool_choice becomes nested Chat shape", () => {
    const out = R2O({
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      tools: [{ type: "function", name: "f", parameters: { type: "object", properties: {} } }],
      tool_choice: { type: "function", name: "f" },
    });
    expect(out.tool_choice).toEqual({ type: "function", function: { name: "f" } });
  });
});
