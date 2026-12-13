// B3: without the ChatGPT plan scope, ChatGptExecutor.execute() answers
// 403 locally. chatCore treats 401/403 as auth errors and would retry with
// refreshWithRetry (up to 3 refreshes rotating the refresh token) even
// though a refresh cannot grant the missing scope. Overriding
// canRefreshCredentials to false in that case skips the ladder entirely
// while keeping the 403 status for the client unchanged.
import { describe, it, expect } from "vitest";
import { ChatGptExecutor } from "../../open-sse/executors/chatgpt.js";
import { CHATGPT_PLAN_SCOPE } from "../../open-sse/config/chatgpt.js";

describe("ChatGptExecutor.canRefreshCredentials — plan scope gate (B3)", () => {
  it("cannot refresh when the plan scope is missing", () => {
    const executor = new ChatGptExecutor();
    expect(executor.canRefreshCredentials({
      refreshToken: "rt-1",
      providerSpecificData: { scopes: ["openid", "profile"] },
    })).toBe(false);
    expect(executor.canRefreshCredentials({
      refreshToken: "rt-1",
      providerSpecificData: {},
    })).toBe(false);
    expect(executor.canRefreshCredentials({ refreshToken: "rt-1" })).toBe(false);
  });

  it("can refresh when the plan scope is present and a refresh token exists", () => {
    const executor = new ChatGptExecutor();
    expect(executor.canRefreshCredentials({
      refreshToken: "rt-1",
      providerSpecificData: { scopes: ["openid", CHATGPT_PLAN_SCOPE] },
    })).toBe(true);
  });

  it("cannot refresh without a refresh token even when the scope is present", () => {
    const executor = new ChatGptExecutor();
    expect(executor.canRefreshCredentials({
      providerSpecificData: { scopes: [CHATGPT_PLAN_SCOPE] },
    })).toBe(false);
  });

  it("execute() still answers 403 (unchanged) when the plan scope is missing", async () => {
    const executor = new ChatGptExecutor();
    const { response } = await executor.execute({
      model: "gpt-5.2",
      body: { input: "hi" },
      stream: true,
      credentials: {
        accessToken: "at-1",
        refreshToken: "rt-1",
        providerSpecificData: { scopes: ["openid"] },
      },
    });
    expect(response.status).toBe(403);
  });
});
