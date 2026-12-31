import { spawn } from "node:child_process";
import { chmod, mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { VIBE_STALL_TIMEOUT_MS, VIBE_WHOAMI_TIMEOUT_MS, HTTP_STATUS } from "../config/runtimeConfig.js";

// The exported constants are fixed at process start (registry snapshot, pipeline).
// A positive env override is read again here so a test can shorten the window
// without re-importing the module (that drops the stubbed fetch).
function fail(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function positiveMs(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
import { BaseExecutor } from "./base.js";
import registry from "../providers/registry/mistral-vibe.js";
import { isVibeKey } from "../services/usage/mistral.js";
import { ROLE } from "../translator/schema/roles.js";
import { CLAUDE_STOP, OPENAI_FINISH } from "../translator/schema/finishReasons.js";

const RPC_INITIALIZE = 1;
const RPC_NEW_SESSION = 2;
const RPC_SET_MODEL = 4;
const RPC_PROMPT = 3;

export const VIBE_PROXY_ERROR = "Vibe ACP cannot enforce this proxy configuration";
export function hasIncompatibleVibeProxy(options) {
  return !!(options?.connectionProxyEnabled || options?.strictProxy || options?.vercelRelayUrl ||
    (options?.proxyPoolId && options.proxyPoolId !== "__none__") || options?.connectionProxyPoolId);
}

// One answer for every route: the error string when any candidate carries a
// proxy Vibe cannot enforce, otherwise null.
export function vibeProxyConfigError(...candidates) {
  return candidates.some(hasIncompatibleVibeProxy) ? VIBE_PROXY_ERROR : null;
}

// The CLI stores immutable plugin packages under VIBE_HOME, including read-only directories.
async function makeDirectoriesRemovable(directory) {
  await chmod(directory, 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await makeDirectoriesRemovable(path.join(directory, entry.name));
  }
}

async function* promptSession(prompt, key, signal, model) {
  signal.throwIfAborted();
  const home = await mkdtemp(path.join(tmpdir(), "9router-vibe-"));
  const cwd = path.join(home, "workspace");
  let child;
  let closed;
  let lines;
  let terminating = null;
  let stallTimer = null;
  let stalled = false;
  const clearStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = null;
  };
  // The pipeline aborts its own stream on stall and does not call this generator's
  // cancel(), so the session has to notice silence itself or the private home leaks.
  const armStall = () => {
    clearStall();
    stallTimer = setTimeout(() => { stalled = true; terminate(); }, positiveMs("VIBE_STALL_TIMEOUT_MS", VIBE_STALL_TIMEOUT_MS));
  };
  // One in-flight kill. Windows taskkill /T is async; POSIX signals the group and
  // waits for killed descendants to finish exiting/reaping before cleaning up home.
  // Callers (abort, stall, finally) share the promise so cleanup waits for the tree.
  function terminate() {
    if (terminating) return terminating;
    const pid = child?.pid;
    terminating = (async () => {
      if (pid && process.platform === "win32") {
        await new Promise((resolve) => {
          const killer = spawn("taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" });
          killer.on("error", () => resolve());
          killer.on("close", () => resolve());
        });
      } else if (pid) {
        try { process.kill(-pid, "SIGKILL"); }
        catch (error) { if (error.code !== "ESRCH") throw error; }
      } else {
        try { child?.kill("SIGKILL"); } catch { /* already gone */ }
      }
      try { lines?.close(); } catch { /* already closed */ }
      child?.stdout?.destroy();
      child?.stdin?.destroy();
      await closed;
      if (pid && process.platform !== "win32") {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          try { process.kill(-pid, 0); }
          catch (error) { if (error.code === "ESRCH" || error.code === "EPERM") break; throw error; }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    })();
    return terminating;
  }
  try {
    await mkdir(cwd);
    await writeFile(path.join(home, "config.toml"), 'disabled_tools = ["*"]\n', { mode: 0o600 });
    signal.throwIfAborted();
    const bin = process.env.VIBE_ACP_BIN || "vibe-acp";
    // npm's Windows shim is a .cmd. spawn without a shell does not run it, and a
    // quoted command keeps a path that contains spaces inside one argv.
    const command = process.platform === "win32" ? `"${String(bin).replaceAll('"', "")}"` : bin;
    child = spawn(command, [], {
      cwd, env: { HOME: home, VIBE_HOME: home, PATH: process.env.PATH, MISTRAL_API_KEY: key },
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      shell: process.platform === "win32",
    });
    let failed = false;
    child.on("error", () => { failed = true; });
    child.stdin.on("error", () => { failed = true; });
    closed = new Promise(resolve => child.once("close", resolve));
    signal.addEventListener("abort", terminate, { once: true });
    lines = createInterface({ input: child.stdout });
    const iterator = lines[Symbol.asyncIterator]();
    const send = packet => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
    let sessionId;
    const sendPrompt = () => send({ id: RPC_PROMPT, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: prompt }] } });
    send({ id: RPC_INITIALIZE, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    armStall();
    for (;;) {
      const line = await iterator.next();
      armStall();
      if (line.done || failed) {
        // A stall is the ACP going silent mid-session (killed by the timer
        // above): a gateway timeout with its own message, distinct from a
        // session that died or was interrupted for other reasons.
        throw fail(stalled ? "Vibe session stalled without output" : "Vibe ACP unavailable or session interrupted",
          stalled ? HTTP_STATUS.GATEWAY_TIMEOUT : 502);
      }
      let packet;
      try { packet = JSON.parse(line.value); }
      catch { throw fail("Vibe ACP unavailable or session interrupted", 502); }
      if (packet.method && packet.id != null) {
        send({ id: packet.id, error: { code: -32601, message: "Client capability unavailable" } });
      } else if (packet.error && packet.id === RPC_SET_MODEL) {
        throw fail("Vibe rejected the model selection", 502);
      } else if (packet.error) {
        throw fail("Vibe ACP rejected the request", 502);
      } else if (packet.id === RPC_INITIALIZE) {
        send({ id: RPC_NEW_SESSION, method: "session/new", params: { cwd, mcpServers: [] } });
      } else if (packet.id === RPC_NEW_SESSION) {
        sessionId = packet.result?.sessionId;
        if (!sessionId) throw fail("Vibe did not return a sessionId", 502);
        if (model === "default") sendPrompt();
        else send({ id: RPC_SET_MODEL, method: "session/set_config_option", params: { sessionId, configId: "model", value: model } });
      } else if (packet.id === RPC_SET_MODEL) {
        const selected = packet.result?.configOptions?.find(option => option.id === "model");
        if (selected?.currentValue !== model) throw fail("Vibe did not select the requested model", 502);
        sendPrompt();
      } else if (packet.id === RPC_PROMPT) {
        if (packet.result?.stopReason !== CLAUDE_STOP.END_TURN) throw fail("Incomplete Vibe response", 502);
        return;
      } else if (packet.method === "session/update" && packet.params?.sessionId === sessionId) {
        const update = packet.params?.update;
        if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") yield update.content.text;
      }
    }
  } finally {
    clearStall();
    signal.removeEventListener("abort", terminate);
    await terminate();
    await closed;
    await makeDirectoriesRemovable(home);
    await rm(home, { recursive: true, force: true });
  }
}

export class MistralVibeExecutor extends BaseExecutor {
  constructor() { super(registry.id, registry.transport); }

  async execute({ model, body, stream, credentials, signal, proxyOptions }) {
    const wrap = response => ({ response, url: registry.transport.baseUrl, headers: {}, transformedBody: { model } });
    const error = (message, status) => wrap(Response.json({ error: { message } }, { status }));
    signal?.throwIfAborted();
    const proxyError = vibeProxyConfigError(proxyOptions, credentials?.providerSpecificData);
    if (proxyError) return error(proxyError, 400);
    const messages = body?.messages;
    if (!registry.models.some(entry => entry.id === model) || body?.tools?.length || !Array.isArray(messages) || !messages.length ||
        messages.some(m => !m || ![ROLE.SYSTEM, ROLE.DEVELOPER, ROLE.USER, ROLE.ASSISTANT].includes(m.role) ||
          !(typeof m.content === "string" || (Array.isArray(m.content) && m.content.every(c => c?.type === "text" && typeof c.text === "string"))))) {
      return error("Mistral Vibe requires a listed CLI model and text messages", 400);
    }
    const stop = new AbortController();
    const signals = [stop.signal];
    if (signal) signals.push(signal);
    const lifetime = AbortSignal.any(signals);
    try {
      const whoamiSignal = AbortSignal.any([
        AbortSignal.timeout(positiveMs("VIBE_WHOAMI_TIMEOUT_MS", VIBE_WHOAMI_TIMEOUT_MS)),
        lifetime,
      ]);
      if (!await isVibeKey(credentials.apiKey, fetch, whoamiSignal)) return error("A Mistral Vibe plan key is required", 403);
      const prompt = messages.map(m => ({ role: m.role, content: typeof m.content === "string" ? m.content : m.content.map(c => c.text).join("") }));
      const session = promptSession(prompt.length === 1 && prompt[0].role === ROLE.USER ? prompt[0].content :
        "Continue this conversation as the assistant:\n" + JSON.stringify(prompt), credentials.apiKey, lifetime, model);
      let next = await session.next();
      if (next.done) return error("Empty Mistral Vibe response", 502);
      const common = { id: "chatcmpl-" + randomUUID(), created: Math.floor(Date.now()/1000), model };
      if (!stream) {
        let content = next.value;
        for await (const text of session) content += text;
        return wrap(Response.json({ ...common, object: "chat.completion", choices: [{ index: 0, message: { role: ROLE.ASSISTANT, content }, finish_reason: OPENAI_FINISH.STOP }] }));
      }
      const encoder = new TextEncoder();
      const chunk = (delta, finish_reason) => encoder.encode("data: " + JSON.stringify({ ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
      let first = true;
      return wrap(new Response(new ReadableStream({
        async pull(controller) {
          try {
            if (!first) next = await session.next();
            if (next.done) {
              controller.enqueue(chunk({}, OPENAI_FINISH.STOP));
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            } else {
              controller.enqueue(chunk(first ? { role: ROLE.ASSISTANT, content: next.value } : { content: next.value }, null));
              first = false;
            }
          } catch (err) {
            if (signal?.aborted || err?.name === "AbortError" || err?.name === "TimeoutError") {
              controller.error(err);
              return;
            }
            const surfaced = Number.isInteger(err?.status) ? err : fail(err?.message || "Vibe ACP unavailable or session interrupted", 502);
            controller.error(surfaced);
          }
        },
        async cancel() { stop.abort(); await session.return(); },
      }), { headers: { "Content-Type": "text/event-stream" } }));
    } catch (err) {
      signal?.throwIfAborted();
      if (err?.name === "AbortError" || err?.name === "TimeoutError") {
        if (signal?.aborted) throw err;
        return error("Mistral plan verification unavailable", 503);
      }
      if (Number.isInteger(err?.status)) return error(err.message, err.status);
      return error("Mistral Vibe ACP failed. Check the Vibe session and vibe-acp installation.", 502);
    }
  }
}
