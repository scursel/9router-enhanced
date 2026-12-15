import { afterEach, expect, it, vi } from "vitest";
import { createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";
import { buildOnStreamComplete } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { saveRequestDetail } from "@/lib/usageDb.js";

vi.mock("@/lib/usageDb.js", () => ({
  saveRequestDetail: vi.fn(async () => {}),
  appendRequestLog: async () => {},
  saveRequestUsage: async () => {},
  trackPendingRequest: vi.fn(),
}));

afterEach(() => vi.unstubAllEnvs());

function item(i, args = "", custom = false) {
  return {
    id: "fc_private_" + i, call_id: "call_private_" + i, name: "private_tool",
    ...(custom ? { type: "custom_tool_call", input: args } : { type: "function_call", arguments: args }),
  };
}
const added = i => ({ type: "response.output_item.added", output_index: i, item: item(i) });
const delta = (i, value) => ({
  type: "response.function_call_arguments.delta", item_id: item(i).id, output_index: i, delta: value,
});
const done = (i, value) => ({ type: "response.output_item.done", item: item(i, value), output_index: i });

async function replay(events, output, enabled = true, usage = null) {
  vi.stubEnv("CODEX_TOOL_DIAGNOSTICS", enabled ? "1" : "0");
  saveRequestDetail.mockClear();
  const opts = { body: {}, provider: "codex", model: "test", stream: true, requestStartTime: Date.now() };
  const { onStreamComplete } = buildOnStreamComplete(opts);
  const transform = createSSETransformStreamWithLogger(
    "openai-responses", "openai", "codex", null, null, "test", null, {}, onStreamComplete
  );
  const terminal = { type: "response.completed", response: { status: "completed", output, usage } };
  const raw = [...events, terminal].map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
  const wire = await new Response(new Response(raw).body.pipeThrough(transform)).text();
  const args = [];
  for (const line of wire.split("\n")) {
    if (!line.startsWith("data: {")) continue;
    for (const tc of JSON.parse(line.slice(6)).choices?.[0]?.delta?.tool_calls || []) {
      args[tc.index] = (args[tc.index] || "") + tc.function.arguments;
    }
  }
  const [detail] = saveRequestDetail.mock.calls.at(-1);
  expect(JSON.stringify(detail)).not.toContain("private");
  return { args, stats: detail.response.toolDiagnostics };
}

it("tracks structural whitespace per interleaved JSON call across escapes and fragmented deltas", async () => {
  const code = JSON.stringify({ code: 'if (x) {\n' + ' '.repeat(12000) + 'private " \\ }' });
  const gap = " \t\r\n".repeat(2500);
  const a = '{"x":' + gap + '1}';
  const events = [added(0), added(1), delta(0, a.slice(0, 5010))];
  for (let i = 0; i < code.length; i += 17) events.push(delta(1, code.slice(i, i + 17)));
  events.push(delta(0, a.slice(5010)), done(0, a), done(1, code));
  const outputs = [item(0, a), item(1, code)];
  const { args, stats } = await replay(events, outputs, true, { input_tokens: 12, output_tokens: 25 });
  expect(args).toEqual([a, code]);
  expect(stats).toMatchObject({
    calls: 2, upstreamChars: a.length + code.length, translatedChars: a.length + code.length,
    snapshotChars: a.length + code.length, structuralWhitespace: gap.length, maxWhitespaceRun: gap.length,
    deltas: Math.ceil(code.length / 17) + 2, usageSource: "upstream", terminal: "completed",
  });
  expect(await replay(events, outputs, false)).toEqual({ args, stats: undefined });
});

it("preserves escaped quotes and backslashes across every boundary", async () => {
  const a = JSON.stringify({ x: '\\"   private "   \\' });
  const { stats } = await replay([added(0), ...[...a].map(c => delta(0, c))], [item(0, a)]);
  expect(stats).toMatchObject({ maxWhitespaceRun: 0, structuralWhitespace: 0 });
});

it("uses a done-only snapshot once and distinguishes missing usage", async () => {
  const a = '{   "x": 1}';
  const { args, stats } = await replay([added(0), done(0, a)], [item(0, a)]);
  expect(args).toEqual([a]);
  expect(stats).toMatchObject({
    calls: 1, maxWhitespaceRun: 3, structuralWhitespace: 4, usageSource: "missing", deltas: 0,
    upstreamChars: a.length, translatedChars: a.length, snapshotChars: a.length,
  });
});

it("counts freeform input length without scanning custom tool text as JSON", async () => {
  const input = " ".repeat(12000) + "private";
  const events = [
    { type: "response.output_item.added", item: item(0, "", true) },
    { type: "response.custom_tool_call_input.delta", item_id: item(0).id, delta: input },
  ];
  const { args, stats } = await replay(events, [item(0, input, true)]);
  expect(args).toEqual([input]);
  expect(stats).toMatchObject({ calls: 1, upstreamChars: input.length, structuralWhitespace: 0, maxWhitespaceRun: 0 });
});

it("reports a repeated delta separately from the authoritative snapshot", async () => {
  const a = '{  "x":1}';
  const { stats } = await replay([added(0), delta(0, "{"), delta(0, "  "), delta(0, "  "), delta(0, '"x":1}')], [item(0, a)]);
  expect(stats).toMatchObject({ upstreamChars: a.length + 2, translatedChars: a.length + 2, snapshotChars: a.length });
});

it("leaves text-only summaries alone", async () => {
  expect((await replay([{ type: "response.output_text.delta", delta: "private" }], [])).stats).toBeUndefined();
});

it("bounds diagnostics without dropping any client calls", async () => {
  const output = Array.from({ length: 130 }, (_, i) => item(i, "{}"));
  const { args, stats } = await replay([], output);
  expect(args).toEqual(Array(130).fill("{}"));
  expect(stats).toMatchObject({ calls: 128, partial: true, translatedChars: 260 });
});
