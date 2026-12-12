/**
 * Closes the two HuggingFace integration follow-ups left by hf2.md:
 *
 *  1. Registry: FLUX.1-Kontext-dev declares `imageField: "image_url"` in
 *     `imageConfig.modelMap` (as upstream 3155c4da does), so the adapter's
 *     explicit-field path — not just its flux-kontext path fallback — drives
 *     the single-`image_url` payload. Every other edit model keeps the
 *     `image_urls` array default.
 *
 *  2. Core binary path: `?response_format=binary` (`binaryOutput`) must never
 *     fetch an http(s) URL taken from a provider response. That URL is
 *     reflected, untrusted data; fetching it server-side turns the handler
 *     into an SSRF oracle (loopback / cloud-metadata / internal hosts). The
 *     contract is preserved for payloads already in hand — `b64_json` and
 *     base64 data URIs decode locally to raw bytes — and an external URL
 *     falls back to the usual JSON body (`data[].url`) for the client to
 *     fetch itself, exactly as the HuggingFace fal adapter already behaves.
 *
 * All upstream interaction is mocked; nothing here touches the network.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleImageGenerationCore } from "../../open-sse/handlers/imageGenerationCore.js";
import huggingface from "../../open-sse/providers/registry/huggingface.js";
import imageAdapter from "../../open-sse/handlers/imageProviders/huggingface.js";

const originalFetch = global.fetch;
const CREDS = { apiKey: "test-token" };
const SCHNELL = "black-forest-labs/FLUX.1-schnell";
const KONTEXT = "black-forest-labs/FLUX.1-Kontext-dev";
const QWEN_EDIT = "Qwen/Qwen-Image-Edit";

// A 1x1 transparent PNG — enough to prove the bytes survive the round trip.
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const modelMap = huggingface.imageConfig.modelMap;

function mockFetchJson(payload) {
  global.fetch = vi.fn(async () => Response.json(payload));
  return global.fetch;
}

async function generateHF(images, { binaryOutput = false, body = {}, log = null } = {}) {
  const fetchMock = mockFetchJson({ images, seed: 42 });
  const result = await handleImageGenerationCore({
    body: { prompt: "x", ...body },
    modelInfo: { provider: "huggingface", model: SCHNELL },
    credentials: CREDS,
    binaryOutput,
    log,
  });
  return { result, fetchMock };
}

async function generateOpenAI(data, { binaryOutput = true, body = {} } = {}) {
  const fetchMock = mockFetchJson({ created: 123, data });
  const result = await handleImageGenerationCore({
    body: { prompt: "x", ...body },
    modelInfo: { provider: "openai", model: "dall-e-3" },
    credentials: CREDS,
    binaryOutput,
    log: null,
  });
  return { result, fetchMock };
}

describe("HuggingFace registry — Kontext imageField", () => {
  it("declares imageField image_url for FLUX.1-Kontext-dev, path and task preserved", () => {
    expect(modelMap[KONTEXT]).toEqual({
      path: "fal-ai/fal-ai/flux-kontext/dev",
      task: "image-to-image",
      imageField: "image_url",
    });
  });

  it("declares imageField on no other modelMap entry (edit models default to image_urls)", () => {
    for (const [hubId, entry] of Object.entries(modelMap)) {
      if (hubId === KONTEXT) continue;
      const field = entry && typeof entry === "object" ? entry.imageField : undefined;
      expect(field, `${hubId} must not declare imageField`).toBeUndefined();
    }
  });

  it("drives the adapter: Kontext sends a single image_url string, first source only", async () => {
    const body = await imageAdapter.buildBody(KONTEXT, {
      prompt: "make it green",
      images: ["data:image/png;base64,AAAA", "data:image/png;base64,BBBB"],
    });

    expect(body).toEqual({ prompt: "make it green", sync_mode: true, image_url: "data:image/png;base64,AAAA" });
  });

  it("keeps image_urls for the other edit models", async () => {
    const body = await imageAdapter.buildBody(QWEN_EDIT, {
      prompt: "make it snow",
      image: "data:image/png;base64,AAAA",
    });

    expect(body).toEqual({ prompt: "make it snow", sync_mode: true, image_urls: ["data:image/png;base64,AAAA"] });
  });
});

describe("image core binaryOutput — external response URLs are never fetched", () => {
  beforeEach(() => {
    global.fetch = vi.fn(async () => {
      throw new Error("fetch must be re-mocked per test");
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("HF https image URL + binary: JSON fallback with data[].url, provider fetch only", async () => {
    const url = "https://v3.fal.media/files/x.png";
    const { result, fetchMock } = await generateHF([{ url }], { binaryOutput: true });

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://router.huggingface.co/fal-ai/fal-ai/flux/schnell");
    expect(result.response.headers.get("content-type")).toContain("application/json");
    expect(await result.response.json()).toMatchObject({ data: [{ url }] });
  });

  it("HF cloud-metadata URL + binary: never fetched, JSON fallback, URL not logged", async () => {
    const url = "https://169.254.169.254/latest/meta-data";
    const log = { debug: vi.fn(), warn: vi.fn() };
    const { result, fetchMock } = await generateHF([{ url }], { binaryOutput: true, log });

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const [calledUrl] of fetchMock.mock.calls) {
      expect(String(calledUrl)).not.toContain("169.254.169.254");
    }
    expect(result.response.headers.get("content-type")).toContain("application/json");
    expect(await result.response.json()).toMatchObject({ data: [{ url }] });

    const warnText = log.warn.mock.calls.flat().join(" ");
    expect(warnText).toMatch(/not fetching/);
    expect(warnText).not.toContain("169.254.169.254");
  });

  it("HF data-URI image + binary: decoded locally to raw PNG bytes, provider fetch only", async () => {
    const { result, fetchMock } = await generateHF([{ url: `data:image/png;base64,${PNG_B64}` }], {
      binaryOutput: true,
    });

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.response.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await result.response.arrayBuffer()).toString("base64")).toBe(PNG_B64);
  });

  it("core-level data-URI url (passthrough adapter) + binary: raw bytes, no second fetch", async () => {
    const { result, fetchMock } = await generateOpenAI([{ url: `data:image/png;base64,${PNG_B64}` }]);

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.response.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await result.response.arrayBuffer()).toString("base64")).toBe(PNG_B64);
  });

  it("passthrough https url + binary: JSON fallback, image URL never fetched", async () => {
    const url = "https://cdn.example.test/generated.png";
    const { result, fetchMock } = await generateOpenAI([{ url }]);

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const [calledUrl] of fetchMock.mock.calls) {
      expect(String(calledUrl)).not.toContain("cdn.example.test");
    }
    expect(result.response.headers.get("content-type")).toContain("application/json");
    expect(await result.response.json()).toEqual({ created: 123, data: [{ url }] });
  });

  it("b64_json + binary: contract preserved (raw bytes)", async () => {
    const { result, fetchMock } = await generateOpenAI([{ b64_json: PNG_B64 }]);

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.response.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await result.response.arrayBuffer()).toString("base64")).toBe(PNG_B64);
  });

  it("b64_json holding a data URI + binary: prefix stripped, raw bytes", async () => {
    const { result } = await generateOpenAI([{ b64_json: `data:image/png;base64,${PNG_B64}` }]);

    expect(result.success).toBe(true);
    expect(Buffer.from(await result.response.arrayBuffer()).toString("base64")).toBe(PNG_B64);
  });

  it("keeps the output_format mime derivation for data-URI binary output", async () => {
    const { result } = await generateOpenAI([{ url: `data:image/png;base64,${PNG_B64}` }], {
      body: { output_format: "jpeg" },
    });

    expect(result.success).toBe(true);
    expect(result.response.headers.get("content-type")).toBe("image/jpeg");
    expect(result.response.headers.get("content-disposition")).toContain('filename="image.jpg"');
  });

  it("without binaryOutput an https url keeps the plain JSON contract", async () => {
    const url = "https://v3.fal.media/files/x.png";
    const { result, fetchMock } = await generateHF([{ url }]);

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await result.response.json()).toMatchObject({ data: [{ url }] });
  });
});
