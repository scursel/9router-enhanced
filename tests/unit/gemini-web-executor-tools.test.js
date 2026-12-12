import { describe, it, expect, vi, beforeEach } from "vitest";

// Offline regression coverage for the gemini-web executor crash
//   500 "hasTools is not defined" (open-sse/executors/gemini-web.js:596)
// which the live smoke hit on an ordinary no-tools request: the non-empty-tools
// case is rejected fail-fast with a 400 at the top of execute(), but a plain
// request still flowed into the browser path and evaluated the never-defined
// `hasTools` identifier after the prompt was sent.
//
// The browser lease is mocked with a fake page: reply capture is DOM polling
// of page.evaluate(), so the fake just reports a stable assistant bubble.

const FAKE_REPLY = "fake gemini reply";

const browserMocks = vi.hoisted(() => {
  const state = { acquireCalls: 0, releaseCalls: 0, insertedText: null, evaluateCalls: 0 };
  const inputEl = { click: async () => {} };
  const page = {
    on: () => {},
    goto: async () => {},
    locator: () => ({ count: async () => 1 }),
    waitForSelector: async () => inputEl,
    keyboard: {
      insertText: async (text) => {
        state.insertedText = text;
      },
      press: async () => {},
    },
    waitForTimeout: async () => {},
    // The executor captures the base reply state right after pressing Enter,
    // before the assistant bubble renders — so the first read is empty and
    // the polling that follows sees the (already stable) reply.
    evaluate: async () => {
      state.evaluateCalls += 1;
      return state.evaluateCalls <= 1
        ? { count: 0, lastText: "", generating: false }
        : { count: 1, lastText: "fake gemini reply", generating: false };
    },
    url: () => "https://gemini.google.com/app",
    close: async () => {},
  };
  const context = {
    addCookies: async () => {},
    newPage: async () => page,
    close: async () => {},
  };
  const browser = {
    newContext: async () => context,
    isConnected: () => true,
    close: async () => {},
  };
  return {
    state,
    acquireGeminiBrowser: async () => {
      state.acquireCalls += 1;
      return browser;
    },
    releaseGeminiBrowser: async () => {
      state.releaseCalls += 1;
    },
  };
});

vi.mock("../../open-sse/executors/gemini-web/browserLease.js", () => ({
  acquireGeminiBrowser: browserMocks.acquireGeminiBrowser,
  releaseGeminiBrowser: browserMocks.releaseGeminiBrowser,
}));

const { GeminiWebExecutor } = await import("../../open-sse/executors/gemini-web.js");

const CREDENTIALS = { apiKey: "__Secure-1PSID=test-psid; __Secure-1PSIDTS=test-psidts" };
const USER_BODY = { messages: [{ role: "user", content: "Say hello" }] };

// waitForGeminiReply polls every 400ms and needs several stable polls.
const REPLY_TIMEOUT = 20000;

async function runExecute(overrides = {}) {
  const executor = new GeminiWebExecutor();
  return executor.execute({
    model: undefined,
    body: USER_BODY,
    stream: false,
    credentials: CREDENTIALS,
    signal: undefined,
    log: undefined,
    ...overrides,
  });
}

describe("gemini-web executor tools handling (hasTools regression)", () => {
  beforeEach(() => {
    browserMocks.state.acquireCalls = 0;
    browserMocks.state.releaseCalls = 0;
    browserMocks.state.insertedText = null;
    browserMocks.state.evaluateCalls = 0;
  });

  it("serves a plain request without tools (no 500 ReferenceError)", async () => {
    const { response } = await runExecute();
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.choices[0].message.content).toBe(FAKE_REPLY);
    expect(browserMocks.state.acquireCalls).toBe(1);
    expect(browserMocks.state.insertedText).toBe("Say hello");
  }, REPLY_TIMEOUT);

  it("serves a request with an empty tools array like a no-tools request", async () => {
    const { response } = await runExecute({ body: { ...USER_BODY, tools: [] } });
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.choices[0].message.content).toBe(FAKE_REPLY);
  }, REPLY_TIMEOUT);

  it("streams a plain request without tools as SSE ending in [DONE]", async () => {
    const { response } = await runExecute({ stream: true });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain(FAKE_REPLY);
    expect(text).toContain("[DONE]");
  }, REPLY_TIMEOUT);

  it("rejects non-empty OpenAI tools fail-fast with 400 before launching a browser", async () => {
    const tools = [
      {
        type: "function",
        function: { name: "get_weather", description: "Get weather", parameters: { type: "object" } },
      },
    ];
    const { response } = await runExecute({ body: { ...USER_BODY, tools } });
    expect(response.status).toBe(400);
    const json = await response.json();
    expect(json.error).toContain("does not support");
    expect(browserMocks.state.acquireCalls).toBe(0);
  });

  it("rejects legacy functions fail-fast with 400 before launching a browser", async () => {
    const functions = [{ name: "get_weather", description: "Get weather", parameters: { type: "object" } }];
    const { response } = await runExecute({ body: { ...USER_BODY, functions } });
    expect(response.status).toBe(400);
    const json = await response.json();
    expect(json.error).toContain("does not support");
    expect(browserMocks.state.acquireCalls).toBe(0);
  });
});
