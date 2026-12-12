// Google AI Plan (google-ai-plan / gaip) — dedicated OFFLINE tests.
// Ported from upstream 17427458 (a8dada61 + d661a58a). No network: the upstream
// fetch is replaced by a directFetch stub returning synthetic Interactions SSE.
import { describe, expect, it } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS } from "../../open-sse/config/providers.js";
import { PROVIDER_CAPABILITIES } from "../../open-sse/providers/capabilities.js";
import { resolveProviderAlias } from "../../open-sse/services/model.js";
import {
  GoogleAiPlanExecutor,
  InteractionsToGemini,
  geminiToInteractionsBody,
} from "../../open-sse/executors/google-ai-plan.js";
import { getExecutor, hasSpecializedExecutor } from "../../open-sse/executors/index.js";
import { generateDpopKey, isDpopPrivateJwk, signDpopProof } from "../../open-sse/utils/dpop.js";
import { toProviderConnectionResponse } from "../../src/lib/providerConnectionResponse.js";
import { getProvider } from "../../src/lib/oauth/providers/index.js";
import { GOOGLE_AI_PLAN_CONFIG } from "../../src/lib/oauth/constants/oauth.js";

const PLAN_TOKEN = "plan-access-token-for-test";

function sseResponse(events) {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

describe("google-ai-plan registration", () => {
  it("is in the registry with alias gaip and the official model list", () => {
    const entry = REGISTRY.find((e) => e.id === "google-ai-plan");
    expect(entry).toBeDefined();
    expect(entry.alias).toBe("gaip");
    expect(entry.models.map((m) => m.id)).toEqual([
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-3.5-flash-lite",
      "gemini-flash-lite-latest",
    ]);
    expect(PROVIDERS["google-ai-plan"]?.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(PROVIDERS["google-ai-plan"]?.interactionsPath).toBe("/interactions:createPerUserQuota");
  });

  it("resolves gaip and google-ai-plan to the same provider", () => {
    expect(resolveProviderAlias("gaip")).toBe("google-ai-plan");
    expect(resolveProviderAlias("google-ai-plan")).toBe("google-ai-plan");
  });

  it("has the Flash-Lite-Latest capability entry (official d661a58a)", () => {
    const caps = PROVIDER_CAPABILITIES["google-ai-plan"]?.["gemini-flash-lite-latest"];
    expect(caps).toMatchObject({ vision: true, reasoning: true, thinkingFormat: "gemini-level", contextWindow: 1048576 });
  });

  it("has a specialized executor registered", () => {
    expect(hasSpecializedExecutor("google-ai-plan")).toBe(true);
    expect(getExecutor("google-ai-plan")).toBeInstanceOf(GoogleAiPlanExecutor);
  });
});

describe("billing fence", () => {
  it("buildHeaders sends only the plan bearer, never an API key", () => {
    const executor = new GoogleAiPlanExecutor();
    const headers = executor.buildHeaders({ accessToken: PLAN_TOKEN, apiKey: "sk-should-never-send" });
    expect(headers.Authorization).toBe(`Bearer ${PLAN_TOKEN}`);
    expect(Object.values(headers).join(" ")).not.toContain("sk-should-never-send");
    expect(headers["x-goog-api-key"]).toBeUndefined();
    expect(headers["x-goog-user-project"]).toBeUndefined();
    expect(headers.DPoP).toBeUndefined();
  });

  it("execute() strips forbidden provider-override headers before fetch", async () => {
    const seen = {};
    const directFetch = async (url, options) => {
      seen.url = url;
      seen.headers = options.headers;
      seen.body = JSON.parse(options.body);
      return sseResponse([
        { event_type: "interaction.created", interaction: { id: "i1", status: "in_progress" } },
        { event_type: "step.start", index: 0, step: { type: "model_output", content: [] } },
        { event_type: "step.delta", index: 0, delta: { type: "text", text: "hello plan" } },
        { event_type: "step.stop", index: 0 },
        {
          event_type: "interaction.completed",
          interaction: { status: "completed", usage: { total_input_tokens: 3, total_output_tokens: 2, total_tokens: 5 } },
        },
      ]);
    };
    const executor = new GoogleAiPlanExecutor();
    const result = await executor.execute({
      model: "gemini-4-hydrogen",
      body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
      stream: true,
      credentials: { accessToken: PLAN_TOKEN, apiKey: "sk-nope" },
      providerOverrides: {
        headers: {
          Authorization: "Bearer attacker",
          "x-goog-user-project": "evil-project",
          "x-goog-api-key": "evil-key",
          DPoP: "evil-proof",
          "X-Custom-Ok": "kept",
        },
      },
      directFetch,
    });
    expect(seen.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota");
    const headerNames = Object.keys(seen.headers).map((k) => k.toLowerCase());
    expect(seen.headers.Authorization).toBe(`Bearer ${PLAN_TOKEN}`);
    expect(headerNames).not.toContain("x-goog-user-project");
    expect(headerNames).not.toContain("x-goog-api-key");
    expect(headerNames).not.toContain("dpop");
    expect(seen.headers["X-Custom-Ok"]).toBe("kept");
    expect(seen.body.store).toBe(false);
    expect(seen.body.model).toBe("gemini-4-hydrogen");
    const text = await result.response.text();
    expect(text).toContain("hello plan");
    expect(text).not.toContain("[DONE]");
  });
});

describe("geminiToInteractionsBody", () => {
  it("converts contents, tools and thinking level; pairs function_result by name", () => {
    const body = geminiToInteractionsBody("models/gemini-4-neon", {
      systemInstruction: { parts: [{ text: "be terse" }] },
      contents: [
        { role: "user", parts: [{ text: "weather?" }] },
        {
          role: "model",
          parts: [
            { thought: true, text: "need tool", thoughtSignature: "sig-thought-1" },
            { functionCall: { name: "get_weather", args: { city: "Tokyo" } } },
          ],
        },
        { role: "user", parts: [{ functionResponse: { name: "get_weather", response: { result: "sunny" } } }] },
      ],
      tools: [{ functionDeclarations: [{ name: "get_weather", description: "w", parameters: { type: "object", properties: {} } }] }],
      generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" }, maxOutputTokens: 512 },
    });
    expect(body.model).toBe("gemini-4-neon");
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(body.system_instruction).toBe("be terse");
    expect(body.generation_config.thinking_level).toBe("high");
    expect(body.generation_config.max_output_tokens).toBe(512);
    expect(body.tools[0].name).toBe("get_weather");
    const call = body.input.find((s) => s.type === "function_call");
    expect(call.id).toMatch(/^call_\d+$/);
    // A signed thought already leads the turn, so the unsigned call carries no signature
    expect(call.signature).toBeUndefined();
    const thought = body.input.find((s) => s.type === "thought");
    expect(thought.signature).toBe("sig-thought-1");
    const result = body.input.find((s) => s.type === "function_result");
    expect(result.call_id).toBe(call.id);
    expect(result.result).toBe("sunny");
  });

  it("unsigned call with no signed thought gets the skip-validator signature", () => {
    const body = geminiToInteractionsBody("gemini-4-hydrogen", {
      contents: [{ role: "model", parts: [{ functionCall: { name: "f", args: {} } }] }],
    });
    const call = body.input.find((s) => s.type === "function_call");
    expect(call.signature).toBe("skip_thought_signature_validator");
  });

  it("replays packed gaip1 thought signatures onto thought steps", () => {
    const body = geminiToInteractionsBody("gemini-4-carbon", {
      contents: [
        {
          role: "model",
          parts: [{ functionCall: { id: "c1", name: "f", args: {} }, thoughtSignature: "gaip1:sigA,sigB:sigOwn" }],
        },
      ],
    });
    const thoughts = body.input.filter((s) => s.type === "thought");
    expect(thoughts.map((t) => t.signature)).toEqual(["sigA", "sigB"]);
    const call = body.input.find((s) => s.type === "function_call");
    expect(call.signature).toBe("sigOwn");
  });
});

describe("InteractionsToGemini folding", () => {
  it("packs thought signatures onto the next function call and maps usage", () => {
    const folder = new InteractionsToGemini("gemini-4-hydrogen");
    folder.push({ event_type: "step.start", index: 0, step: { type: "thought", summary: [] } });
    folder.push({ event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "sigT" } });
    folder.push({ event_type: "step.stop", index: 0 });
    folder.push({ event_type: "step.start", index: 1, step: { type: "function_call", id: "call9", name: "f", arguments: { a: 1 }, signature: "sigOwn" } });
    folder.push({ event_type: "step.stop", index: 1 });
    const chunks = folder.push({
      event_type: "interaction.completed",
      interaction: { status: "completed", usage: { total_input_tokens: 10, total_output_tokens: 4, total_thought_tokens: 2, total_tokens: 16 } },
    });
    const callPart = folder.parts.find((p) => p.functionCall);
    expect(callPart.thoughtSignature).toBe("gaip1:sigT:sigOwn");
    expect(folder.completed).toBe(true);
    expect(folder.error).toBeNull();
    const last = chunks[chunks.length - 1];
    expect(last.candidates[0].finishReason).toBe("STOP");
    expect(last.usageMetadata).toMatchObject({ promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 2, totalTokenCount: 16 });
  });

  it("reports failed/cancelled interactions as errors, never success", () => {
    const folder = new InteractionsToGemini("m");
    folder.push({ event_type: "interaction.completed", interaction: { status: "failed", error: { code: 500, message: "boom" } } });
    expect(folder.completed).toBe(false);
    expect(folder.error).toMatchObject({ code: 500, message: "boom" });
  });

  it("toJson merges adjacent text deltas", () => {
    const folder = new InteractionsToGemini("m");
    folder.push({ event_type: "step.start", index: 0, step: { type: "model_output", content: [] } });
    folder.push({ event_type: "step.delta", index: 0, delta: { type: "text", text: "hel" } });
    folder.push({ event_type: "step.delta", index: 0, delta: { type: "text", text: "lo" } });
    folder.push({ event_type: "interaction.completed", interaction: { status: "completed", usage: {} } });
    const json = folder.toJson();
    expect(json.candidates[0].content.parts).toEqual([{ text: "hello" }]);
  });
});

describe("error matrix (official)", () => {
  const executor = new GoogleAiPlanExecutor();
  const fakeResponse = (status) => ({ status, headers: new Headers() });

  it("429 monthly allowance wording stays 429 with allowance message", () => {
    // Official wording class: \breached + "your monthly" + allowance/limit
    const parsed = executor.parseError(fakeResponse(429), JSON.stringify({ error: { message: "You have reached your monthly allowance limit" } }));
    expect(parsed.status).toBe(429);
    expect(parsed.message).toMatch(/monthly Google AI Ultra plan allowance/);
  });

  it("429 QuotaFailure with a monthly quotaId also means allowance", () => {
    const parsed = executor.parseError(fakeResponse(429), JSON.stringify({
      error: {
        message: "quota",
        details: [{ "@type": "x/google.rpc.QuotaFailure", violations: [{ quotaId: "PerMonthQuota", quotaValue: "100" }] }],
      },
    }));
    expect(parsed.status).toBe(429);
    expect(parsed.message).toMatch(/monthly Google AI Ultra plan allowance/);
  });

  it("429 burst wording stays 429 without allowance claim", () => {
    const parsed = executor.parseError(fakeResponse(429), JSON.stringify({ error: { message: "Rate limit exceeded, retry shortly" } }));
    expect(parsed.status).toBe(429);
    expect(parsed.message).toMatch(/limiting requests/);
  });

  it("429 sanitized zero limit means unavailable on this plan (400)", () => {
    const parsed = executor.parseError(fakeResponse(429), JSON.stringify({ error: { message: "rate limit exceeded for model gemini-4-hydrogen (limit: 0 tokens per month)" } }));
    expect(parsed.status).toBe(400);
    expect(parsed.message).toMatch(/isn't available on the Google AI Ultra plan/);
  });

  it("403 scope insufficient asks to reconnect", () => {
    const parsed = executor.parseError(fakeResponse(403), JSON.stringify({ error: { message: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" } }));
    expect(parsed.message).toMatch(/Reconnect and approve access/);
  });

  it("403 provisioning becomes transient 503; other 403 means no eligible plan", () => {
    const provisioning = executor.parseError(fakeResponse(403), JSON.stringify({ error: { message: "propagation of the new permission may take a few minutes" } }));
    expect(provisioning.status).toBe(503);
    const ineligible = executor.parseError(fakeResponse(403), JSON.stringify({ error: { message: "PERMISSION_DENIED" } }));
    expect(ineligible.status).toBe(403);
    expect(ineligible.message).toMatch(/doesn't have an eligible/);
  });

  it("computeRetryDelay retries only the provisioning 403, with backoff", async () => {
    const provisioning = new Response("propagation of the new permission may take a few minutes", { status: 403 });
    expect(await executor.computeRetryDelay(provisioning, 1)).toBe(2000);
    const other = new Response("PERMISSION_DENIED", { status: 403 });
    expect(await executor.computeRetryDelay(other, 1)).toBe(false);
    const not403 = new Response("x", { status: 429 });
    expect(await executor.computeRetryDelay(not403, 1)).toBeNull();
  });
});

describe("DPoP (RFC 9449) offline", () => {
  it("generates a valid P-256 private JWK and refuses incomplete keys", async () => {
    const key = await generateDpopKey();
    expect(isDpopPrivateJwk(key)).toBe(true);
    expect(isDpopPrivateJwk({ kty: "EC", crv: "P-256", x: key.x, y: key.y })).toBe(false);
    expect(key.d).toBeUndefined; // sanity: property exists on generated key
    expect(typeof key.d).toBe("string");
  });

  it("signs a proof whose header carries only public JWK members", async () => {
    const key = await generateDpopKey();
    const proof = await signDpopProof({
      key,
      url: "https://oauth2.googleapis.com/token?x=1",
      jti: "test-jti",
      iat: 1700000000,
      nonce: "n-1",
    });
    const [headerB64, payloadB64, signatureB64] = proof.split(".");
    expect(signatureB64).toBeTruthy();
    const header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
    expect(header).toMatchObject({ typ: "dpop+jwt", alg: "ES256" });
    expect(header.jwk).toMatchObject({ kty: "EC", crv: "P-256" });
    expect(header.jwk.d).toBeUndefined();
    const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    expect(payload).toMatchObject({ jti: "test-jti", htm: "POST", htu: "https://oauth2.googleapis.com/token", iat: 1700000000, nonce: "n-1" });
  });
});

describe("OAuth sign-in handler (dashboard auth path)", () => {
  it("is registered for authorization_code_pkce with Google endpoints", () => {
    const handler = getProvider("google-ai-plan");
    expect(handler.flowType).toBe("authorization_code_pkce");
    expect(GOOGLE_AI_PLAN_CONFIG.tokenUrl).toBe("https://oauth2.googleapis.com/token");
    const authUrl = handler.buildAuthUrl(GOOGLE_AI_PLAN_CONFIG, "http://localhost:20128/callback", "state-1", "challenge-1");
    expect(authUrl).toContain("client_id=");
    expect(authUrl).toContain("code_challenge_method=S256");
    expect(authUrl).toContain("generative-language.peruserquota");
    expect(authUrl).toContain("nonce=");
  });
});

describe("credential redaction", () => {
  it("never exposes the DPoP private key in connection responses", () => {
    const response = toProviderConnectionResponse({
      id: "c1",
      provider: "google-ai-plan",
      name: "Ultra",
      accessToken: "at-secret",
      refreshToken: "rt-secret",
      providerSpecificData: { dpopJwk: { kty: "EC", d: "private-should-not-leak" }, sub: "123", dpopNonce: "n" },
    });
    expect(response.accessToken).toBeUndefined();
    expect(response.refreshToken).toBeUndefined();
    expect(response.providerSpecificData.dpopJwk).toBeUndefined();
    expect(response.providerSpecificData.sub).toBe("123");
    expect(JSON.stringify(response)).not.toContain("private-should-not-leak");
  });
});
