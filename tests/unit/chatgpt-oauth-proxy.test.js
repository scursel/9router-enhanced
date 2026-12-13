// M2: the ChatGPT loopback callback proxy (127.0.0.1:1456) must only record
// the issued client_id after validating the pending session and the Origin
// (isLoopbackOrigin). Before the fix, any cross-site page could fire
// fetch("http://127.0.0.1:1456/auth/callback?client_id=oaiapp_X", {mode:
// "no-cors"}) during a sign-in and poison the in-memory registration that
// later authorize calls prefer.
import { describe, it, expect, afterEach, vi } from "vitest";
import http from "node:http";
import {
  startChatGptProxy,
  stopChatGptProxy,
  registerChatGptSession,
  getChatGptSessionStatus,
  clearChatGptSession,
  rememberChatGptClientId,
  getChatGptClientId,
} from "../../src/lib/oauth/utils/server.js";

const BASELINE_CLIENT_ID = "oaiapp_baseline123";

async function ensureProxyStarted() {
  // A previous callback may have stopped the listener (finally block) and
  // its close can still be draining; retry briefly instead of racing it.
  let started = await startChatGptProxy();
  for (let attempt = 0; !started.success && attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    started = await startChatGptProxy();
  }
  expect(started.success).toBe(true);
}

function getCallback(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: 1456, path, method: "GET", headers: { Connection: "close", ...headers } },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function registerSession(state) {
  expect(registerChatGptSession({
    state,
    codeVerifier: "test-verifier",
    redirectUri: "http://127.0.0.1:1456/auth/callback",
    nonce: "test-nonce",
  })).toBe(true);
}

afterEach(() => {
  stopChatGptProxy();
  vi.restoreAllMocks();
});

describe("ChatGPT loopback callback proxy — client_id recording guard (M2)", () => {
  it("does not record client_id when there is no pending session", async () => {
    await ensureProxyStarted();
    rememberChatGptClientId(BASELINE_CLIENT_ID);

    const res = await getCallback("/auth/callback?state=unknown-state&client_id=oaiapp_evilnosession&code=abc");

    expect(res.status).toBe(400);
    expect(getChatGptClientId()).toBe(BASELINE_CLIENT_ID);
  });

  it("rejects a cross-site Origin with 403 and does not record client_id", async () => {
    await ensureProxyStarted();
    rememberChatGptClientId(BASELINE_CLIENT_ID);
    registerSession("chatgpt-cross-origin-state");

    const res = await getCallback(
      "/auth/callback?state=chatgpt-cross-origin-state&client_id=oaiapp_evilcrossorigin&code=abc",
      { Origin: "https://evil.example" },
    );

    expect(res.status).toBe(403);
    expect(res.body).toContain("Cross-origin callback rejected");
    expect(getChatGptClientId()).toBe(BASELINE_CLIENT_ID);
    // The live sign-in flow must survive the rejected hit untouched.
    expect(getChatGptSessionStatus("chatgpt-cross-origin-state")?.status).toBe("pending");
    clearChatGptSession("chatgpt-cross-origin-state");
  });

  it("records client_id for a valid session with no Origin (top-level redirect)", async () => {
    await ensureProxyStarted();
    rememberChatGptClientId(BASELINE_CLIENT_ID);
    registerSession("chatgpt-valid-no-origin-state");

    // error= settles the flow through the catch path before any token
    // exchange import/network call, while still exercising the recording.
    const res = await getCallback(
      "/auth/callback?state=chatgpt-valid-no-origin-state&client_id=oaiapp_validnoorigin1&error=access_denied",
    );

    expect(res.status).toBe(200);
    expect(getChatGptClientId()).toBe("oaiapp_validnoorigin1");
    expect(getChatGptSessionStatus("chatgpt-valid-no-origin-state")?.status).toBe("error");
    clearChatGptSession("chatgpt-valid-no-origin-state");
  });

  it("records client_id for a valid session with a loopback Origin", async () => {
    await ensureProxyStarted();
    rememberChatGptClientId(BASELINE_CLIENT_ID);
    registerSession("chatgpt-valid-loopback-origin-state");

    const res = await getCallback(
      "/auth/callback?state=chatgpt-valid-loopback-origin-state&client_id=oaiapp_validloopback1&error=access_denied",
      { Origin: "http://127.0.0.1:1456" },
    );

    expect(res.status).toBe(200);
    expect(getChatGptClientId()).toBe("oaiapp_validloopback1");
    clearChatGptSession("chatgpt-valid-loopback-origin-state");
  });
});
