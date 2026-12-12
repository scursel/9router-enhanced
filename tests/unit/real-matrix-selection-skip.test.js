// Offline regression tests for the REAL translator matrix selection/skip
// fixes (smoke-providers / thinking / all-formats). Synthetic model lists
// only — no network, no DB, no credentials. Pins:
//  - a valid chat model is selected even when non-chat entries come first
//    in the catalog (the OpenRouter embedding-first bug),
//  - an explicitly chosen model is never swapped for another id,
//  - internal skips go through the Vitest context with a sanitized cause
//    instead of false passes, and the three REAL suites contain no
//    `expect(true)` placeholders anymore.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  explicitModelFromEnv,
  isChatModelEntry,
  normalizeExplicitModel,
  pickChatModel,
  sanitizeSkipReason,
  skipWith,
} from "../translator/real/realSelection.js";
import { getModelsByProviderId } from "../../open-sse/config/providerModels.js";
import { modelKind } from "../../open-sse/providers/models/schema.js";

// OpenRouter-shaped synthetic catalog: embedding first, then the other
// non-chat kinds, chat last. The old smoke picker (kind test on `type`
// only, which is absent here) returned the embedding entry; the old
// all-formats fallback returned the trailing systemone entry.
const OPENROUTER_LIKE = [
  { id: "openai/text-embedding-3-large", kind: "embedding" },
  { id: "openai/text-embedding-3-small", kind: "embedding" },
  { id: "qwen/qwen3-embedding-8b", kind: "embedding" },
  { id: "perplexity/pplx-embed-v1-4b", kind: "embedding" },
  { id: "openai/gpt-4o-mini-tts", kind: "tts" },
  { id: "openai/dall-e-3", kind: "image" },
  { id: "google/veo-3.1", kind: "video" },
  { id: "typesafe/jev-1.13", kind: "systemone" },
  { id: "vendor/some-chat-1b" },
];

describe("pickChatModel: chat selection", () => {
  it("skips embedding/tts/image/video/systemone entries and picks the chat model", () => {
    expect(pickChatModel(OPENROUTER_LIKE)).toBe("vendor/some-chat-1b");
  });

  it("returns null when the catalog holds no valid chat model", () => {
    expect(pickChatModel(OPENROUTER_LIKE.slice(0, -1))).toBeNull();
    expect(pickChatModel([])).toBeNull();
    expect(pickChatModel(undefined)).toBeNull();
  });

  it("vetoes a kind-less entry whose id names a non-chat modality", () => {
    const mislabeled = [
      { id: "acme/text-embedding-3" },
      { id: "acme/pplx-embed-v1" },
      { id: "acme/whisper-1" },
      { id: "acme/real-chat" },
    ];
    expect(pickChatModel(mislabeled)).toBe("acme/real-chat");
    expect(isChatModelEntry(mislabeled[0])).toBe(false);
    expect(isChatModelEntry({ id: "acme/real-chat" })).toBe(true);
    expect(isChatModelEntry({ id: "acme/embed-model", kind: "llm" })).toBe(false);
  });

  it("treats legacy `type: \"llm\"` and bare entries as chat, other types as non-chat", () => {
    expect(isChatModelEntry({ id: "a/chat", type: "llm" })).toBe(true);
    expect(isChatModelEntry({ id: "a/chat", kind: "llm" })).toBe(true);
    expect(isChatModelEntry({ id: "a/voice", type: "tts" })).toBe(false);
    expect(isChatModelEntry({ id: "a/voice", kind: "stt" })).toBe(false);
    expect(isChatModelEntry({ id: "a/decision", kind: "systemone" })).toBe(false);
    expect(isChatModelEntry({ id: "a/pic", kind: "imageToText" })).toBe(false);
    expect(isChatModelEntry(null)).toBe(false);
    expect(isChatModelEntry({})).toBe(false);
  });

  it("keeps the first chat entry in catalog order", () => {
    const models = [{ id: "v/chat-a" }, { id: "v/chat-b" }];
    expect(pickChatModel(models)).toBe("v/chat-a");
  });
});

describe("pickChatModel: reasoning filter", () => {
  const models = [
    { id: "v/plain-chat" },
    { id: "v/embed-thing", kind: "embedding" },
    { id: "v/reasoning-chat" },
  ];
  const isReasoning = (id) => id === "v/reasoning-chat";

  it("without reasoning, picks the first chat model", () => {
    expect(pickChatModel(models)).toBe("v/plain-chat");
  });

  it("with reasoning, picks the first reasoning-capable chat model", () => {
    expect(pickChatModel(models, { reasoning: true, isReasoningCapable: isReasoning })).toBe("v/reasoning-chat");
  });

  it("with reasoning and no capable entry, returns null (never a non-reasoning chat)", () => {
    expect(pickChatModel(models, { reasoning: true, isReasoningCapable: () => false })).toBeNull();
  });
});

describe("explicit models are never swapped", () => {
  it("returns an explicit id verbatim even when it looks non-chat", () => {
    expect(pickChatModel(OPENROUTER_LIKE, { explicitModel: "openai/text-embedding-3-large" }))
      .toBe("openai/text-embedding-3-large");
    expect(pickChatModel([], { explicitModel: "chosen/model" })).toBe("chosen/model");
  });

  it("bypasses the reasoning filter for an explicit id", () => {
    expect(pickChatModel([{ id: "v/plain" }], {
      explicitModel: "v/plain",
      reasoning: true,
      isReasoningCapable: () => false,
    })).toBe("v/plain");
  });

  it("strips only a matching provider prefix, keeps vendor slashes", () => {
    expect(normalizeExplicitModel("openrouter/openai/gpt-4o-mini", "openrouter")).toBe("openai/gpt-4o-mini");
    expect(normalizeExplicitModel("openai/gpt-4o-mini", "openrouter")).toBe("openai/gpt-4o-mini");
    expect(normalizeExplicitModel("  plain-id  ", "openrouter")).toBe("plain-id");
    expect(normalizeExplicitModel("", "openrouter")).toBeNull();
    expect(normalizeExplicitModel(undefined, "openrouter")).toBeNull();
  });

  it("reads REAL_MODEL_<PROVIDER> ahead of the generic REAL_MODEL", () => {
    const env = { REAL_MODEL_OPENROUTER: "vendor/chat-x", REAL_MODEL: "vendor/chat-y" };
    expect(explicitModelFromEnv(env, "openrouter")).toBe("vendor/chat-x");
    expect(explicitModelFromEnv({ REAL_MODEL: "vendor/chat-y" }, "openrouter")).toBeNull();
    expect(explicitModelFromEnv({ REAL_MODEL: "chat-y" }, "openrouter")).toBe("chat-y");
    expect(explicitModelFromEnv({ REAL_MODEL: "openrouter/vendor/chat-z" }, "openrouter")).toBe("vendor/chat-z");
    expect(explicitModelFromEnv({ REAL_MODEL_OPENROUTER: "openrouter/vendor/chat-w" }, "openrouter")).toBe("vendor/chat-w");
  });

  it("ignores a generic REAL_MODEL qualified for another provider", () => {
    expect(explicitModelFromEnv({ REAL_MODEL: "kiro/some-model" }, "openrouter")).toBeNull();
    expect(explicitModelFromEnv({}, "openrouter")).toBeNull();
    expect(explicitModelFromEnv(undefined, "openrouter")).toBeNull();
  });
});

describe("real registry: OpenRouter concrete regression (offline)", () => {
  it("has no chat model in the static openrouter catalog, so selection is null", () => {
    const models = getModelsByProviderId("openrouter");
    expect(models.length).toBeGreaterThan(0);
    // Every static entry is embedding/tts/image/video/systemone — the old
    // smoke picker sent a chat prompt to the first (embedding) entry.
    expect(pickChatModel(models)).toBeNull();
  });

  it("never selects a non-chat entry for providers that do have chat models", () => {
    for (const providerId of ["cloudflare-ai", "grok-web"]) {
      const models = getModelsByProviderId(providerId);
      const picked = pickChatModel(models);
      expect(picked, providerId).toBeTruthy();
      const entry = models.find((m) => m.id === picked);
      expect(modelKind(entry), `${providerId}/${picked}`).toBe("llm");
      expect(isChatModelEntry(entry), `${providerId}/${picked}`).toBe(true);
    }
  });
});

describe("skipWith: Vitest-context skips with sanitized causes", () => {
  function fakeCtx() {
    const calls = [];
    return {
      calls,
      skip(note) {
        calls.push(note);
        const err = new Error("vitest-skip-sentinel");
        err.isSkipSentinel = true;
        throw err;
      },
    };
  }

  it("forwards one sanitized note to ctx.skip and propagates its throw", () => {
    const ctx = fakeCtx();
    expect(() => skipWith(ctx, "no usable credential (openrouter)")).toThrow("vitest-skip-sentinel");
    expect(ctx.calls).toEqual(["no usable credential (openrouter)"]);
  });

  it("redacts secret-shaped content from the note", () => {
    const ctx = fakeCtx();
    expect(() => skipWith(ctx, "failed token=sk-fakefakefake123 https://x.test/?key=abc Bearer abc.def.ghi")).toThrow();
    expect(ctx.calls).toHaveLength(1);
    expect(ctx.calls[0]).not.toContain("sk-fakefakefake123");
    expect(ctx.calls[0]).not.toContain("abc");
    expect(ctx.calls[0]).toContain("[redacted]");
  });

  it("fails closed (throws) instead of passing when no context is available", () => {
    expect(() => skipWith(undefined, "no usable credential")).toThrow(/real-test skip without Vitest context/);
    expect(() => skipWith(null, "no usable credential")).toThrow(/no usable credential/);
    expect(() => skipWith({}, "no usable credential")).toThrow(/no usable credential/);
  });

  it("sanitizeSkipReason collapses whitespace and truncates", () => {
    const out = sanitizeSkipReason(`a\n\n  b\t${"x".repeat(500)}`);
    expect(out).not.toContain("\n");
    expect(out.length).toBeLessThanOrEqual(200);
    expect(sanitizeSkipReason("")).toBe("skipped");
    expect(sanitizeSkipReason("credential/quota status 429 (kiro)")).toBe("credential/quota status 429 (kiro)");
  });
});

describe("the three REAL suites: no false passes, skips via context", () => {
  const root = new URL("../../", import.meta.url);
  const read = (rel) => readFileSync(new URL(rel, root), "utf8");
  const suites = [
    "tests/translator/real/smoke-providers.real.test.js",
    "tests/translator/real/thinking.real.test.js",
    "tests/translator/real/all-formats.real.test.js",
  ];

  it("contains no expect(true) placeholder pass in any of the three suites", () => {
    for (const rel of suites) {
      expect(read(rel), rel).not.toMatch(/expect\(true\)/);
    }
  });

  it("routes internal skips through skipWith(ctx, ...) in every suite", () => {
    for (const rel of suites) {
      const src = read(rel);
      expect(src, rel).toContain("skipWith(ctx,");
      expect(src, rel).toContain("realSelection.js");
    }
  });

  it("keeps real assertions: empty/invalid SSE still asserted, rejections still thrown", () => {
    const smoke = read(suites[0]);
    expect(smoke).toContain("empty response");
    expect(smoke).toContain("throw new Error");
    const thinking = read(suites[1]);
    expect(thinking).toContain("thinking REJECTED");
    const allFormats = read(suites[2]);
    expect(allFormats).toContain("empty SSE");
    expect(allFormats).toContain("invalid SSE shape");
    // all-formats keeps its full format x scenario matrix shape.
    expect(allFormats).toContain("SCENARIOS");
    expect(allFormats).toContain("BUILDERS");
  });
});
