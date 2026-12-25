// The claude→openai leg dropped every `document` block, so a PDF sent by a Claude
// client vanished silently on models that declare pdf input (seen on SubQ Savant).
import { afterEach, describe, expect, it, vi } from "vitest";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const PROVIDER = "openai-compatible-chat-subq";
const PDF_MODEL = "subq-savant-1.5";
const pdf = (extra = {}) => ({ type: "document", source: { type: "base64", media_type: "application/pdf", data: "UERG" }, ...extra });
const translate = (content, { model = PDF_MODEL, target = FORMATS.OPENAI, before = [] } = {}) =>
  translateRequest(FORMATS.CLAUDE, target, model, { messages: [...before, { role: "user", content }] }, true, null, PROVIDER);
const toolUse = { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "Read", input: {} }] };

describe("claude→openai document blocks", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("forwards a base64 PDF as an OpenAI file part, in order", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = translate([pdf({ title: "report.pdf" }), { type: "text", text: "summarize" }]);
    expect(out.messages.at(-1).content).toEqual([
      { type: "file", file: { filename: "report.pdf", file_data: "data:application/pdf;base64,UERG" } },
      { type: "text", text: "summarize" },
    ]);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("block types");
  });

  it("always sends a .pdf filename", () => {
    expect(translate([pdf()]).messages.at(-1).content[0].file.filename).toBe("document.pdf");
    expect(translate([pdf({ title: "Q3" })]).messages.at(-1).content[0].file.filename).toBe("Q3.pdf");
  });

  it("turns a plain-text document into text", () => {
    const out = translate([{ type: "document", title: "notes", source: { type: "text", media_type: "text/plain", data: "hello" } }]);
    expect(JSON.stringify(out.messages)).toContain("hello");
  });

  it("leaves a visible notice for a source it cannot forward", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = translate([{ type: "document", source: { type: "url", url: "https://example.com/a.pdf" } }, { type: "text", text: "read" }]);
    expect(JSON.stringify(out.messages)).toContain("[file omitted:");
  });

  it("moves a tool_result PDF to the following user turn without leaking base64 into the tool text", () => {
    const out = translate([{ type: "tool_result", tool_use_id: "call_1", content: [pdf()] }], { before: [toolUse] });
    const i = out.messages.findIndex((m) => m.role === "tool");
    expect(out.messages[i].content).not.toContain("UERG");
    expect(out.messages[i + 1].role).toBe("user");
    expect(JSON.stringify(out.messages[i + 1].content)).toContain("call_1");
    expect(out.messages[i + 1].content.find((p) => p.type === "file")?.file.file_data).toBe("data:application/pdf;base64,UERG");
  });

  it("does not send file parts to a model without declared pdf input", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = translate([pdf(), { type: "text", text: "hi" }], { model: "unknown-text-model" });
    expect(JSON.stringify(out.messages)).not.toContain("UERG");
  });

  it("does not leak file parts into the Responses target, which has no mapping for them", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = translate([pdf(), { type: "text", text: "hi" }], { target: FORMATS.OPENAI_RESPONSES });
    expect(JSON.stringify(out)).not.toContain("UERG");
  });
});
