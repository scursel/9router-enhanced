// OpenAI → Kiro (AWS CodeWhisperer) request translation.
import { describe, it, expect, vi } from "vitest";

// Offline-safe prefetch stub: the real fetchImageAsBase64 does DNS + SSRF
// pinning + network fetch — none of that may run in these tests. Control its
// result per-test through the hoisted holder instead (success = inlined
// data URI, null = safe-fetch failure), then drive the REAL
// prefetchRemoteImages() so the integration path (prefetch → translator) is
// exercised end to end without any network.
const prefetchFetch = vi.hoisted(() => ({ impl: async () => null }));
vi.mock("../../open-sse/translator/concerns/image.js", async (orig) => {
  const actual = await orig();
  return { ...actual, fetchImageAsBase64: (...args) => prefetchFetch.impl(...args) };
});

import "./registerAll.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { prefetchRemoteImages } from "../../open-sse/translator/concerns/prefetch.js";

const O2K = (body) => translateRequest(FORMATS.OPENAI, FORMATS.KIRO, "m", body, true, null, "kiro");
const R2K = (model, body) => translateRequest(
  FORMATS.OPENAI_RESPONSES,
  FORMATS.KIRO,
  model,
  body,
  true,
  null,
  "kiro"
);

describe("OpenAI → Kiro", () => {
  it.each([
    ["high", "gpt-5.6-sol"],
    ["medium", "gpt-5.6-terra"],
    ["low", "gpt-5.6-luna"],
  ])("preserves Responses reasoning.effort %s through the full Kiro route", (effort, model) => {
    const out = R2K(model, {
      input: "Use the requested effort",
      reasoning: { effort },
    });

    expect(out.additionalModelRequestFields).toEqual({
      reasoning: { effort },
    });
    expect(out.systemPrompt || "").not.toContain("<thinking_mode>");
    expect(out.systemPrompt || "").not.toContain("<max_thinking_length>");
  });

  // openai-to-kiro.js — safeJSONParse guards bad tool-call JSON (fixed in PR #1582)
  it("malformed tool arguments do not throw the whole request", () => {
    expect(() =>
      O2K({
        messages: [
          { role: "user", content: "go" },
          { role: "assistant", content: "", tool_calls: [
            { id: "c1", type: "function", function: { name: "f", arguments: "{not json" } },
          ] },
          { role: "tool", tool_call_id: "c1", content: "r" },
        ],
      })
    ).not.toThrow();
  });

  // openai-to-kiro.js — maxTokens hardcoded to 32000, ignoring body.max_tokens.
  // Now an explicit client max_tokens is respected (32000 only when absent/invalid).
  it("respects client max_tokens", () => {
    const out = O2K({ max_tokens: 100, messages: [{ role: "user", content: "hi" }] });
    expect(out.inferenceConfig?.maxTokens, "client max_tokens ignored").toBe(100);
  });

  // Fractional limits must floor to a usable integer. In particular a fraction
  // in (0, 1) floors to 0 — which is not a usable limit — so the translator
  // must fall back to 32000 rather than emit maxTokens 0 / drop inferenceConfig.
  it.each([
    [100.9, 100, "fraction floors down"],
    [0.5, 32000, "fraction flooring to 0 falls back to the default"],
  ])("fractional client max_tokens %s → %s (%s)", (input, expected) => {
    const out = O2K({ max_tokens: input, messages: [{ role: "user", content: "hi" }] });
    expect(out.inferenceConfig?.maxTokens).toBe(expected);
  });

  // openai-to-kiro.js — remote http image fallback (changed shape but same
  // contract): the translator must never fetch, so it cannot inline the URL
  // itself; it marks the attachment explicitly as "[Image: url]" text and
  // leaves inlining to the prefetch step (client must NOT mistake it for a
  // delivered image — for delivered bytes, assert pendingImages/images bytes
  // via the base64 + prefetch integration tests below). This test only pins
  // the fallback contract (explicit marker, no raw-URL confusion, no fetch).
  it("unprefetched remote image keeps an explicit [Image: url] fallback marker", () => {
    const out = O2K({
      messages: [{ role: "user", content: [
        { type: "text", text: "see" },
        { type: "image_url", image_url: { url: "https://x.com/p.png" } },
      ] }],
    });
    const current = out.conversationState?.currentMessage?.userInputMessage || {};
    const content = current.content || "";
    expect(content, "fallback marker lost").toContain("[Image: https://x.com/p.png]");
    expect(current.images, "nothing was inlined — no image payload may be present").toBeUndefined();
  });

  // Base64 images ARE delivered: assert actual wire bytes + structure.
  it("inlines a base64 image_url into the Kiro images payload with verified bytes", () => {
    const bytes = "aGVsbG8td29ybGQ=";
    const hex = Buffer.from(bytes, "base64").toString("hex");
    const out = O2K({
      messages: [{ role: "user", content: [
        { type: "text", text: "see" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${bytes}` } },
      ] }],
    });
    const current = out.conversationState?.currentMessage?.userInputMessage || {};
    expect(current.images).toHaveLength(1);
    expect(current.images[0]).toEqual({ format: "png", source: { bytes } });
    // The delivered bytes must decode to the exact client bytes (no truncation).
    const deliveredHex = Buffer.from(current.images[0].source.bytes, "base64").toString("hex");
    expect(deliveredHex, "image bytes corrupted").toBe(hex);
    expect(current.content, "companion text lost").toContain("see");
  });

  // Prefetch (safe, mocked fetch-side) + translator = full remote-image path.
  // Offline: the image.js fetch boundary above is mocked, so the REAL
  // prefetchRemoteImages() runs with no network/DNS — per-test impl returns a
  // valid inlined data URI. The translator itself never fetches — verify the
  // inlined data URI it consumed becomes a structurally valid Kiro image with
  // the exact expected bytes.
  it("prefetch-inlined remote image arrives as verified bytes in the Kiro payload", async () => {
    const fetched = {
      url: "data:image/png;base64,iVBORw0KGgo=",
      mimeType: "image/png",
    };
    prefetchFetch.impl = async () => fetched;
    try {
      const body = {
        messages: [{ role: "user", content: [
          { type: "text", text: "look" },
          { type: "image_url", image_url: { url: "https://x.com/remote.png" } },
        ] }],
      };
      const n = await prefetchRemoteImages(body, FORMATS.OPENAI, FORMATS.KIRO);
      expect(n, "mocked fetch must inline the remote URL").toBe(1);
      expect(body.messages[0].content[1].image_url.url).toBe(fetched.url);
      const out = O2K(body);
      const current = out.conversationState?.currentMessage?.userInputMessage || {};
      // The final Kiro payload must carry the image structurally AND with the
      // exact prefetched bytes (magic-byte header decodes correctly).
      expect(current.images, "prefetched image must reach the wire payload").toHaveLength(1);
      expect(current.images[0]).toEqual({
        format: "png",
        source: { bytes: "iVBORw0KGgo=" },
      });
      const decoded = Buffer.from(current.images[0].source.bytes, "base64");
      expect([...decoded.slice(0, 4)], "not PNG magic bytes").toEqual([0x89, 0x50, 0x4e, 0x47]);
      expect(current.content, "companion text lost").toContain("look");
    } finally {
      prefetchFetch.impl = async () => null;
    }
  });

  // Prefetch failure (safe-fetch SSRF/size/fetch error → null) leaves the
  // remote URL in place; the translator must then emit the explicit fallback
  // marker rather than dropping the reference or inventing image bytes.
  // This test runs the REAL prefetch with the mocked fetch boundary failing.
  it("prefetch failure falls back to the explicit [Image: url] marker", async () => {
    prefetchFetch.impl = async () => null; // safe-fetch failure
    const body = {
      messages: [{ role: "user", content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "https://x.com/unreachable.png" } },
      ] }],
    };
    const n = await prefetchRemoteImages(body, FORMATS.OPENAI, FORMATS.KIRO);
    // Failed safe-fetch → nothing inlined; the URL survives to the translator.
    expect(n).toBe(0);
    expect(body.messages[0].content[1].image_url.url).toBe("https://x.com/unreachable.png");
    const out = O2K(body);
    const current = out.conversationState?.currentMessage?.userInputMessage || {};
    expect(current.images, "failed prefetch must not fabricate image bytes").toBeUndefined();
    expect(current.content || "").toContain("[Image: https://x.com/unreachable.png]");
  });
});
