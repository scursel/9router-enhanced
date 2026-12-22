// Stage 5 of the v0.6.5 sync: upstream's encrypted replay cache, exercised through the
// fork's own chatCore. The cache may only ever give a signed turn back to the
// conversation, API key and account that produced it.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from "vitest";

const tempDir = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-replay-"));
  vi.stubEnv("DATA_DIR", dir);
  vi.stubGlobal("_dbAdapter", undefined);
  return dir;
});

const upstream = vi.hoisted(() => ({ replies: [], bodies: [] }));
vi.mock("../../open-sse/utils/proxyFetch.js", async (original) => ({
  ...(await original()),
  proxyAwareFetch: vi.fn(async (_url, init) => {
    upstream.bodies.push(JSON.parse(init.body));
    const reply = upstream.replies.shift();
    if (!reply) throw new Error("unexpected upstream call");
    return reply();
  }),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const { runInProbeContext } = await import("../../open-sse/utils/probeContext.js");
const { getAdapter } = await import("../../src/lib/db/driver.js");
const { drainPendingUsage, exportDb, importDb } = await import("../../src/lib/db/index.js");
const { backupDbLite } = await import("../../src/lib/db/backup.js");

let db;
beforeAll(async () => { db = await getAdapter(); });
afterAll(async () => {
  await drainPendingUsage();
  db?.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
});
beforeEach(() => {
  db.run("DELETE FROM thinkingCache");
  upstream.replies.length = 0;
  upstream.bodies.length = 0;
});

const cached = () => db.get("SELECT COUNT(*) AS n FROM thinkingCache").n;
const sse = (events) => () => new Response(
  events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
  { headers: { "content-type": "text/event-stream" } },
);

// Structurally valid signature with fake contents (same shape as claude-thinking-store.test.js).
function signature(seed) {
  const bytes = (field, payload) => [(field << 3) | 2, payload.length, ...payload];
  const channel = [0x08, 16, 0x18, 2, 0x38, 1, ...bytes(8, [...Buffer.from("thinking")])];
  const container = [...bytes(1, channel), ...bytes(5, Array(32).fill(seed))];
  return Buffer.from([0x08, 4, ...bytes(2, container), 0x18, 1]).toString("base64");
}
// Fernet-shaped blob: version byte, 8 zero bytes, IV, one block and a MAC of filler.
const encrypted = (seed) => Buffer.concat([Buffer.from([0x80]), Buffer.alloc(8), Buffer.alloc(64, seed)]).toString("base64url");

const claudeTurn = (n) => sse([
  { type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], usage: { input_tokens: 1, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: `plan ${n}` } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: signature(n) } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: `toolu_${n}`, name: "ls", input: {} } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
  { type: "message_stop" },
]);

const codexTurn = (n) => {
  const items = [
    { type: "reasoning", id: `rs_${n}`, summary: [], encrypted_content: encrypted(n) },
    { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "ls", arguments: "{}", status: "completed" },
  ];
  return sse([
    { type: "response.created", response: { id: `resp_${n}`, status: "in_progress", output: [] } },
    ...items.flatMap((item, output_index) => [
      { type: "response.output_item.added", output_index, item },
      { type: "response.output_item.done", output_index, item },
    ]),
    { type: "response.completed", response: { id: `resp_${n}`, status: "completed", output: items, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ]);
};

const PROVIDERS = {
  claude: { model: "claude-opus-5-5", id: "toolu_", turn: claudeTurn, seen: (body) => JSON.stringify(body.messages), mark: signature },
  codex: { model: "gpt-5.5", id: "call_", turn: codexTurn, seen: (body) => JSON.stringify(body.input), mark: encrypted },
};

// OpenAI client: it only ever sees tool calls, never the signed reasoning.
function history(provider, turns) {
  const messages = [{ role: "user", content: "list files" }];
  for (let n = 1; n <= turns; n++) {
    const id = `${PROVIDERS[provider].id}${n}`;
    messages.push(
      { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "ls", arguments: "{}" } }] },
      { role: "tool", tool_call_id: id, content: `result ${n}` },
    );
  }
  return messages;
}

async function send(provider, turns, { session = "s1", apiKey = "key-a", account = "acc-1", accountChanged } = {}) {
  const { model, turn } = PROVIDERS[provider];
  upstream.replies.push(turn(turns + 1));
  const result = await handleChatCore({
    body: {
      model: `${provider}/${model}`, stream: true, reasoning_effort: "high", messages: history(provider, turns),
      tools: [{ type: "function", function: { name: "ls", description: "list", parameters: { type: "object", properties: {} } } }],
    },
    modelInfo: { provider, model },
    credentials: { accessToken: "fake-token", connectionId: account, providerSpecificData: {} },
    connectionId: account, apiKey, accountChanged,
    clientRawRequest: { endpoint: "/v1/chat/completions", headers: { "x-session-id": session }, body: {} },
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  expect(result.success, result.error).toBe(true);
  await result.response.text();
  return upstream.bodies.at(-1);
}

const replayed = (provider, body, n = 1) => PROVIDERS[provider].seen(body).includes(PROVIDERS[provider].mark(n));

describe.each(["claude", "codex"])("%s signed reasoning replay", (provider) => {
  it("returns every signed turn to the same conversation, across a long tool loop", async () => {
    for (let turns = 0; turns <= 6; turns++) {
      const body = await send(provider, turns);
      for (let n = 1; n <= turns; n++) expect(replayed(provider, body, n), `turn ${n} of ${turns}`).toBe(true);
    }
  });

  it("never crosses API keys that share one account", async () => {
    await send(provider, 0);
    expect(cached()).toBeGreaterThan(0);
    expect(replayed(provider, await send(provider, 1, { apiKey: "key-b" }))).toBe(false);
  });

  it("never crosses sessions", async () => {
    await send(provider, 0);
    expect(replayed(provider, await send(provider, 1, { session: "s2" }))).toBe(false);
  });

  it("applies the provider's own rule when the account changes", async () => {
    await send(provider, 0);
    const body = await send(provider, 1, { account: "acc-2", accountChanged: true });
    // Codex blobs are valid for the whole session; Claude signatures belong to one connection.
    expect(replayed(provider, body)).toBe(provider === "codex");
  });

  it("health probes neither read nor write the cache", async () => {
    await runInProbeContext(() => send(provider, 0));
    expect(cached()).toBe(0);
    await send(provider, 0);
    const before = cached();
    const { value } = await runInProbeContext(() => send(provider, 1));
    expect(replayed(provider, value)).toBe(false);
    expect(cached()).toBe(before);
  });
});

describe("replay data at rest", () => {
  it("is encrypted, and the key file is private", async () => {
    await send("claude", 0);
    expect(JSON.stringify(db.all("SELECT * FROM thinkingCache"))).not.toMatch(/plan 1|key-a|toolu_1/);
    const key = path.join(tempDir, "auth", "thinking-cache.key");
    expect(fs.statSync(key).size).toBe(32);
    if (process.platform !== "win32") expect(fs.statSync(key).mode & 0o777).toBe(0o600);
  });

  it("stays out of exports and safety backups, and an import clears it", async () => {
    await send("claude", 0);
    const payload = await exportDb();
    expect(JSON.stringify(payload)).not.toContain("thinkingCache");

    const dest = path.join(tempDir, "copy");
    fs.mkdirSync(dest);
    await backupDbLite(db, dest);
    const copy = new DatabaseSync(path.join(dest, "data.sqlite"));
    const tables = copy.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
    copy.close();
    expect(tables).toContain("apiKeys");
    expect(tables).not.toContain("thinkingCache");

    expect(cached()).toBeGreaterThan(0);
    await importDb(payload);
    expect(cached()).toBe(0);
  });
});
