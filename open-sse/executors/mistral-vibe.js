import { spawn } from "node:child_process";
import { chmod, mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { BaseExecutor } from "./base.js";
import registry from "../providers/registry/mistral-vibe.js";
import mistral from "../providers/registry/mistral.js";

export async function isVibeKey(key, fetcher = fetch, signal = AbortSignal.timeout(10000)) {
  const response = await fetcher(mistral.transport.usage.whoamiUrl, {
    headers: { Authorization: `Bearer ${key}` }, signal, redirect: "error",
  });
  return response.ok && (await response.json()).plan_type?.toUpperCase() === "CHAT";
}

// The CLI stores immutable plugin packages under VIBE_HOME, including read-only directories.
async function makeDirectoriesRemovable(directory) {
  await chmod(directory, 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await makeDirectoriesRemovable(path.join(directory, entry.name));
  }
}

async function* promptSession(prompt, key, signal) {
  const home = await mkdtemp(path.join(tmpdir(), "9router-vibe-"));
  const cwd = path.join(home, "workspace");
  let child;
  let closed;
  try {
    await mkdir(cwd);
    await writeFile(path.join(home, "config.toml"), 'disabled_tools = ["*"]\n', { mode: 0o600 });
    child = spawn(process.env.VIBE_ACP_BIN || "vibe-acp", [], {
      cwd, env: { HOME: home, VIBE_HOME: home, PATH: process.env.PATH, MISTRAL_API_KEY: key },
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "ignore"], signal, killSignal: "SIGKILL",
    });
    let failed = false;
    child.on("error", () => { failed = true; });
    child.stdin.on("error", () => { failed = true; });
    closed = new Promise(resolve => child.once("close", resolve));
    const lines = createInterface({ input: child.stdout });
    const iterator = lines[Symbol.asyncIterator]();
    const send = packet => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
    let sessionId;
    send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    for (;;) {
      const line = await iterator.next();
      if (line.done || failed) throw new Error("Vibe ACP unavailable or session interrupted");
      const packet = JSON.parse(line.value);
      if (packet.method && packet.id != null) {
        send({ id: packet.id, error: { code: -32601, message: "Client capability unavailable" } });
      } else if (packet.error) {
        throw new Error("Vibe ACP rejected the request");
      } else if (packet.id === 1) {
        send({ id: 2, method: "session/new", params: { cwd, mcpServers: [] } });
      } else if (packet.id === 2) {
        sessionId = packet.result.sessionId;
        send({ id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: prompt }] } });
      } else if (packet.id === 3) {
        if (packet.result?.stopReason !== "end_turn") throw new Error("Incomplete Vibe response");
        return;
      } else if (packet.method === "session/update" && packet.params.sessionId === sessionId) {
        const update = packet.params.update;
        if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") yield update.content.text;
      }
    }
  } finally {
    if (child?.pid && process.platform !== "win32") {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    } else {
      child?.kill("SIGKILL");
    }
    await closed;
    await makeDirectoriesRemovable(home);
    await rm(home, { recursive: true, force: true });
  }
}

export class MistralVibeExecutor extends BaseExecutor {
  constructor() { super(registry.id, registry.transport); }

  async execute({ model, body, stream, credentials, signal }) {
    const wrap = response => ({ response, url: registry.transport.baseUrl, headers: {}, transformedBody: { model } });
    const error = (message, status) => wrap(Response.json({ error: { message } }, { status }));
    const messages = body?.messages;
    if (model !== "default" || body.tools?.length || !Array.isArray(messages) || !messages.length ||
        messages.some(m => !["system", "developer", "user", "assistant"].includes(m.role) ||
          !(typeof m.content === "string" || (Array.isArray(m.content) && m.content.every(c => c?.type === "text" && typeof c.text === "string"))))) {
      return error("Mistral Vibe supports the default CLI model and text conversations only", 400);
    }
    const stop = new AbortController();
    const signals = [stop.signal, AbortSignal.timeout(180000)];
    if (signal) signals.push(signal);
    const lifetime = AbortSignal.any(signals);
    try {
      if (!await isVibeKey(credentials.apiKey, fetch, lifetime)) return error("A Mistral Vibe plan key is required", 403);
      const prompt = messages.map(m => ({ role: m.role, content: typeof m.content === "string" ? m.content : m.content.map(c => c.text).join("") }));
      const session = promptSession(prompt.length === 1 && prompt[0].role === "user" ? prompt[0].content :
        "Continue this conversation as the assistant:\n" + JSON.stringify(prompt), credentials.apiKey, lifetime);
      let next = await session.next();
      if (next.done) return error("Empty Mistral Vibe response", 502);
      const common = { id: "chatcmpl-" + randomUUID(), created: Math.floor(Date.now()/1000), model };
      if (!stream) {
        let content = next.value;
        for await (const text of session) content += text;
        return wrap(Response.json({ ...common, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }));
      }
      const encoder = new TextEncoder();
      const chunk = (delta, finish_reason) => encoder.encode("data: " + JSON.stringify({ ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
      let first = true;
      return wrap(new Response(new ReadableStream({
        async pull(controller) {
          if (!first) next = await session.next();
          if (next.done) {
            controller.enqueue(chunk({}, "stop"));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          } else {
            controller.enqueue(chunk(first ? { role: "assistant", content: next.value } : { content: next.value }, null));
            first = false;
          }
        },
        async cancel() { stop.abort(); await session.return(); },
      }), { headers: { "Content-Type": "text/event-stream" } }));
    } catch {
      return error("Mistral Vibe ACP failed. Check the Vibe session and vibe-acp installation.", 502);
    }
  }
}
